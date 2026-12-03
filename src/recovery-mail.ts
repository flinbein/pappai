import nodemailer from 'nodemailer';

export async function sendRecoveryMail(to:string, accounts: { name:string; team:string; url:string }[]) {
  const host=process.env.PAPPAI_SMTP_HOST, from=process.env.PAPPAI_SMTP_FROM;
  const user=process.env.PAPPAI_SMTP_USER, pass=process.env.PAPPAI_SMTP_PASSWORD;
  if (!host || !from || !user || !pass) throw Error('SMTP is not configured');
  const secure=process.env.PAPPAI_SMTP_TLS!=='starttls';
  const mail=nodemailer.createTransport({host,port:Number(process.env.PAPPAI_SMTP_PORT || (secure?465:587)),
    secure, requireTLS:!secure, auth:{user,pass}, connectionTimeout:10000, socketTimeout:15000});
  const links = accounts.map(({name,team,url}) =>
    `${name.replace(/[\r\n]/g, ' ')} (${team.replace(/[\r\n]/g, ' ')})\n${url}`).join('\n\n');
  await mail.sendMail({from,to,subject:'pappai · Passkey registration',
    text:`Open the link for the account where you want to register a passkey. Each link expires in 10 minutes.\n\n${links}\n`});
}
