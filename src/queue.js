// Runs async jobs one at a time, in order. A failed job does not stop the ones after it.
// Transactions from one account must go through one queue: two built from the same
// sequence number cannot both succeed.
export function createQueue() {
  let tail = Promise.resolve();
  let size = 0;
  return {
    run(job) {
      size += 1;
      const result = tail.then(job);
      tail = result.then(() => {}, () => {}).then(() => { size -= 1; });
      return result;
    },
    get size() { return size; },
    idle: () => tail,
  };
}
