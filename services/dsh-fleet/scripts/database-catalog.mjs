export const DATABASES = Object.freeze([
  {
    key: 'gateway',
    prefix: 'gateway',
    label: 'Gateway',
    coreTables: ['users', 'tokens', 'channels', 'logs', 'options'],
  },
  {
    key: 'controlPlane',
    prefix: 'control-plane',
    label: 'Control Plane',
    coreTables: ['policies', 'roles', 'employees', 'devices', 'settings', 'join_keys', 'plugins', 'reports', 'audit'],
  },
]);
