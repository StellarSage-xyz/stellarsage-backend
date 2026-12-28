// One JSON object per line. Callers pass ids, hashes and counts: never tokens, keys, questions or answers.
const write = (level) => (event, fields = {}) => {
  const line = JSON.stringify({ at: new Date().toISOString(), level, event, ...fields });
  (level === 'info' ? console.log : console.error)(line);
};

export const consoleLog = { info: write('info'), warn: write('warn'), error: write('error') };
export const silentLog = { info() {}, warn() {}, error() {} };
