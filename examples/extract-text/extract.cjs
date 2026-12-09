const {readFileSync} = require('node:fs');

const {text} = JSON.parse(readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(text.trim()));
