import nodemailer from 'nodemailer'

export function createMailer(config) {
  const smtp = config.smtp
  if (!smtp?.host || !smtp.user || !smtp.pass || !smtp.from) return null
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: { user: smtp.user, pass: smtp.pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  })
  return {
    async send({ to, subject, text, html }) {
      return transport.sendMail({ from: smtp.from, to, subject, text, html })
    },
  }
}
