// 团队插件库的业务规则集中在这里；HTTP caller 与 tests 使用同一 interface。
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { sha256 } from './store.mjs';

export const PLUGIN_MAX_BYTES = 32 * 1024 * 1024;
const pluginExt = (name) => (/\.(tgz|tar\.gz|zip)$/i.test(String(name ?? '')) ? String(name).toLowerCase() : '');
const looksLikeArchive = (buf) => (buf.length > 3 && buf[0] === 0x1f && buf[1] === 0x8b)
  || (buf.length > 3 && buf[0] === 0x50 && buf[1] === 0x4b);
const canApprove = (actor) => actor.perms === null || actor.perms.includes('plugins:approve');
const canSee = (actor, row) => row.status === 'approved' || actor.kind === 'root'
  || row.uploader_employee_id === actor.employee?.id || canApprove(actor);
const view = (row) => ({
  id: row.id, name: row.name, version: row.version, description: row.description,
  filename: row.filename, size: row.size, sha256: row.sha256, status: row.status,
  uploader: row.uploader, createdAt: row.created_at, reviewedBy: row.reviewed_by,
  reviewedAt: row.reviewed_at, reviewNote: row.review_note, downloads: row.downloads,
});

class ReleaseError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new ReleaseError(status, message); };

export class PluginReleases {
  constructor(store, { directory, warn = console.warn }) {
    this.store = store;
    this.directory = directory;
    this.warn = warn;
  }

  async #result(actor, work) {
    try {
      if (!actor) fail(401, '需要已入网的设备令牌（或 root）');
      return await work();
    } catch (error) {
      if (error instanceof ReleaseError) return { ok: false, status: error.status, error: error.message };
      throw error;
    }
  }

  #transaction(work) {
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.store.db.exec('COMMIT');
      return result;
    } catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
  }

  #get(id) {
    const row = this.store.getPlugin(id);
    if (!row) fail(404, '插件不存在');
    return row;
  }

  #save(bytes, digest) {
    const file = path.join(this.directory, digest);
    const verify = () => {
      if (!lstatSync(file).isFile() || !readFileSync(file).equals(bytes)) {
        throw new Error('已有插件包内容校验失败，未覆盖原文件');
      }
    };
    mkdirSync(this.directory, { recursive: true });
    if (existsSync(file)) { verify(); return; }
    const temporary = path.join(this.directory, `.${digest}.${randomUUID()}.tmp`);
    try {
      const fd = openSync(temporary, 'wx', 0o644);
      try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      // 只发布完整包；独占链接不会覆盖相同摘要下已有内容。
      try { linkSync(temporary, file); }
      catch (error) { if (error.code !== 'EEXIST') throw error; verify(); }
      if (process.platform !== 'win32') {
        const directory = openSync(this.directory, 'r');
        try { fsyncSync(directory); } finally { closeSync(directory); }
      }
    } finally { rmSync(temporary, { force: true }); }
  }

  list(actor) { return this.#result(actor, () => {
    const all = this.store.listPlugins(), visible = all.filter((row) => canSee(actor, row));
    return { ok: true, plugins: visible.map(view), hidden: all.length - visible.length,
      me: actor.kind === 'employee' ? actor.employee.username : 'root',
      canApprove: canApprove(actor), maxBytes: PLUGIN_MAX_BYTES };
  }); }

  upload(actor, metadata, bytes) { return this.#result(actor, () => {
    const name = String(metadata.name ?? '').trim(), filename = String(metadata.filename ?? '').trim();
    if (!name) fail(400, '插件要有名字');
    if (!pluginExt(filename)) fail(400, '只收 .tgz / .tar.gz / .zip');
    if (!bytes.length) fail(400, '包体是空的');
    if (bytes.length > PLUGIN_MAX_BYTES) fail(413, `包太大（上限 ${Math.round(PLUGIN_MAX_BYTES / 1048576)}MB）`);
    if (!looksLikeArchive(bytes)) fail(400, '这不是 gzip 或 zip 包（魔数对不上）');
    return this.#transaction(() => {
      const digest = sha256(bytes);
      this.#save(bytes, digest);
      const row = this.store.insertPlugin({ name, version: metadata.version, description: metadata.description,
        filename, size: bytes.length, sha256: digest, status: 'pending',
        uploader: actor.label, uploaderEmployeeId: actor.employee?.id ?? null });
      this.store.audit(actor.label, 'plugin.upload', name, `id=${row.id} ${bytes.length}B sha=${digest.slice(0, 12)}`);
      return { ok: true, status: 201, plugin: view(row), dup: Boolean(this.store.findPluginBySha(digest)?.id !== row.id) };
    });
  }); }

  review(actor, id, decision) { return this.#result(actor, async () => {
    if (!canApprove(actor)) {
      this.store.audit(actor.label, 'deny', 'plugins:approve', `review #${id}`);
      fail(403, `没有「审批插件」权限（当前身份：${actor.label}）`);
    }
    this.#get(id);
    // HTTP 先授权与查记录，再读取 body；tests 也可直接传入 decision。
    const body = typeof decision === 'function' ? await decision() : decision;
    return this.#transaction(() => {
      this.#get(id);
      const approved = Boolean(body.approve);
      const updated = this.store.reviewPlugin(id, { approve: approved, by: actor.label, note: body.note });
      this.store.audit(actor.label, approved ? 'plugin.approve' : 'plugin.reject', updated.name, `id=${updated.id} ${body.note ?? ''}`);
      return { ok: true, plugin: view(updated) };
    });
  }); }

  download(actor, id) { return this.#result(actor, () => {
    const row = this.#get(id);
    if (!canSee(actor, row)) fail(403, '这条还在待审，只有上传者和审批者能取');
    const file = path.join(this.directory, row.sha256);
    if (!existsSync(file)) fail(410, '文件不在了（控制面数据目录被清理过？）');
    const bytes = readFileSync(file);
    this.store.bumpPluginDownload(row.id);
    return { ok: true, bytes, filename: row.filename,
      contentType: pluginExt(row.filename) === '.zip' ? 'application/zip' : 'application/gzip' };
  }); }

  remove(actor, id) { return this.#result(actor, () => {
    const { row, stillUsed } = this.#transaction(() => {
      const row = this.#get(id);
      const mine = actor.kind === 'employee' && row.uploader_employee_id === actor.employee?.id;
      if (!mine && !canApprove(actor)) fail(403, '只能删自己上传的，或者要「审批插件」权限');
      if (mine && row.status === 'approved' && !canApprove(actor)) fail(403, '已上架的插件要审批权限才能删');
      this.store.deletePlugin(row.id);
      this.store.audit(actor.label, 'plugin.delete', row.name, `id=${row.id}`);
      return { row, stillUsed: Boolean(this.store.findPluginBySha(row.sha256)) };
    });
    let keptFileForOthers = stillUsed;
    if (!stillUsed) {
      try {
        // 记录与成功审计已提交。重新锁库核对引用，避免另一个进程上传时删掉共享包。
        keptFileForOthers = this.#transaction(() => {
          if (this.store.findPluginBySha(row.sha256)) return true;
          rmSync(path.join(this.directory, row.sha256), { force: true });
          return false;
        });
      } catch (error) {
        this.warn(`Plugin Release ${row.id} 记录已删除，包文件清理失败，保留供维护处理：${error.message ?? error}`);
      }
    }
    return { ok: true, deleted: row.id, keptFileForOthers };
  }); }
}
