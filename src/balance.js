// Warns before the accounts that pay fees, reserves and contract rent run out of XLM.
// Without XLM nothing can be settled, and payers would have to reclaim their money themselves.
export function createBalanceCheck({ config, chain, log }) {
  const addresses = [...new Set([config.platform.publicKey(), config.sponsor.publicKey()])];
  return async function check() {
    if (config.lowBalanceXlm === 0) return;
    for (const address of addresses) {
      try {
        const spendable = await chain.spendableXlm(address);
        if (spendable < config.lowBalanceXlm) log.error('low_balance', { address, spendableXlm: spendable, limitXlm: config.lowBalanceXlm });
      } catch (e) {
        log.warn('balance_check_failed', { address, error: e.message });
      }
    }
  };
}
