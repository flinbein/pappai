import { connect } from 'node:net';

export function request(path: string, message: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const s = connect(path, () => s.write(JSON.stringify(message) + '\n'));
    let buf = '';
    s.on('data', d => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) { resolve(JSON.parse(buf.slice(0, i))); s.end(); } });
    s.on('error', reject);
  });
}
