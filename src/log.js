/** One JSON object per line, so logs from both replicas can be merged and filtered. */
export function createLogger(fields = {}) {
  const write = (level) => (msg, extra = {}) => {
    const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields, ...extra });
    if (level === "error") console.error(line);
    else console.log(line);
  };
  return { info: write("info"), warn: write("warn"), error: write("error") };
}

export const silentLogger = { info() {}, warn() {}, error() {} };
