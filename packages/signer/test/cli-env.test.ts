import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_MAX_VOUCHER_WEI,
  DEFAULT_PAYMASTER_POSTOP_GAS,
  DEFAULT_PAYMASTER_VERIFICATION_GAS,
  parseBudgets,
  parsePaymasters,
  resolveAudience,
  resolveAuditPath,
  resolveBudgetStatePath,
  resolveKillSwitchPath,
  resolveMaxVoucherWei,
  resolvePaymasterPostOpGas,
  resolvePaymasterVerificationGas,
} from "../src/cli-env.js";

describe("resolveKillSwitchPath", () => {
  it("uses SIGNER_KILL_SWITCH_PATH when set", () => {
    const path = resolveKillSwitchPath({ SIGNER_KILL_SWITCH_PATH: "/custom/kill" });
    assert.equal(path, "/custom/kill");
  });

  it("defaults to KILL_SWITCH beside SIGNER_STATE_PATH", () => {
    const path = resolveKillSwitchPath({ SIGNER_STATE_PATH: "/data/signer-state.json" });
    assert.equal(path, "/data/KILL_SWITCH");
  });

  it("defaults to the current directory when SIGNER_STATE_PATH is also unset", () => {
    const path = resolveKillSwitchPath({});
    assert.equal(path, "KILL_SWITCH");
  });
});

describe("resolveAuditPath", () => {
  it("uses SIGNER_AUDIT_PATH when set", () => {
    const path = resolveAuditPath({ SIGNER_AUDIT_PATH: "/custom/audit.jsonl" });
    assert.equal(path, "/custom/audit.jsonl");
  });

  it("defaults to signer-audit.jsonl beside SIGNER_STATE_PATH — the same volume, zero extra config", () => {
    const path = resolveAuditPath({ SIGNER_STATE_PATH: "/data/signer-state.json" });
    assert.equal(path, "/data/signer-audit.jsonl");
  });

  it("kill switch and audit paths never collide with each other or the state file", () => {
    const env = { SIGNER_STATE_PATH: "/data/signer-state.json" };
    const killSwitch = resolveKillSwitchPath(env);
    const audit = resolveAuditPath(env);
    assert.notEqual(killSwitch, audit);
    assert.notEqual(killSwitch, env.SIGNER_STATE_PATH);
    assert.notEqual(audit, env.SIGNER_STATE_PATH);
  });
});

describe("resolveBudgetStatePath", () => {
  it("uses SIGNER_BUDGET_STATE_PATH when set", () => {
    const path = resolveBudgetStatePath({ SIGNER_BUDGET_STATE_PATH: "/custom/budgets.json" });
    assert.equal(path, "/custom/budgets.json");
  });

  it("defaults to signer-budgets.json beside SIGNER_STATE_PATH", () => {
    const path = resolveBudgetStatePath({ SIGNER_STATE_PATH: "/data/signer-state.json" });
    assert.equal(path, "/data/signer-budgets.json");
  });

  it("never collides with the kill switch, audit, or state paths", () => {
    const env = { SIGNER_STATE_PATH: "/data/signer-state.json" };
    const budget = resolveBudgetStatePath(env);
    assert.notEqual(budget, resolveKillSwitchPath(env));
    assert.notEqual(budget, resolveAuditPath(env));
    assert.notEqual(budget, env.SIGNER_STATE_PATH);
  });
});

describe("resolveMaxVoucherWei", () => {
  it("defaults to 0.03 native token in wei when SIGNER_MAX_VOUCHER_WEI is unset", () => {
    assert.equal(DEFAULT_MAX_VOUCHER_WEI, "30000000000000000");
    assert.equal(resolveMaxVoucherWei({}), 30_000_000_000_000_000n);
  });

  it("uses SIGNER_MAX_VOUCHER_WEI when set", () => {
    assert.equal(resolveMaxVoucherWei({ SIGNER_MAX_VOUCHER_WEI: "5000000000000000" }), 5_000_000_000_000_000n);
  });

  it("throws on a non-integer SIGNER_MAX_VOUCHER_WEI", () => {
    assert.throws(() => resolveMaxVoucherWei({ SIGNER_MAX_VOUCHER_WEI: "not-a-number" }));
    assert.throws(() => resolveMaxVoucherWei({ SIGNER_MAX_VOUCHER_WEI: "-5" }));
    assert.throws(() => resolveMaxVoucherWei({ SIGNER_MAX_VOUCHER_WEI: "1.5" }));
  });
});

describe("parseBudgets", () => {
  it("returns undefined when SIGNER_BUDGETS is unset — the feature-disabled case", () => {
    assert.equal(parseBudgets({}), undefined);
  });

  it("parses a valid SIGNER_BUDGETS JSON array into ChainBudget[]", () => {
    const env = { SIGNER_BUDGETS: '[{"chainId":100,"dailyCapWei":"2000000000000000000"}]' };
    const budgets = parseBudgets(env);
    assert.deepEqual(budgets, [{ chainId: 100, dailyCapWei: 2_000_000_000_000_000_000n }]);
  });

  it("parses multiple chain entries", () => {
    const env = {
      SIGNER_BUDGETS: '[{"chainId":100,"dailyCapWei":"1"},{"chainId":1,"dailyCapWei":"2"}]',
    };
    const budgets = parseBudgets(env);
    assert.deepEqual(budgets, [
      { chainId: 100, dailyCapWei: 1n },
      { chainId: 1, dailyCapWei: 2n },
    ]);
  });

  it("throws on invalid JSON", () => {
    assert.throws(() => parseBudgets({ SIGNER_BUDGETS: "{not json" }));
  });

  it("throws when SIGNER_BUDGETS is not a JSON array", () => {
    assert.throws(() => parseBudgets({ SIGNER_BUDGETS: '{"chainId":100,"dailyCapWei":"1"}' }));
  });

  it("throws when an entry's chainId is not an integer", () => {
    assert.throws(() => parseBudgets({ SIGNER_BUDGETS: '[{"chainId":"100","dailyCapWei":"1"}]' }));
    assert.throws(() => parseBudgets({ SIGNER_BUDGETS: '[{"chainId":1.5,"dailyCapWei":"1"}]' }));
  });

  it("throws when an entry's dailyCapWei is not a non-negative integer string", () => {
    assert.throws(() => parseBudgets({ SIGNER_BUDGETS: '[{"chainId":100,"dailyCapWei":2000}]' }));
    assert.throws(() => parseBudgets({ SIGNER_BUDGETS: '[{"chainId":100,"dailyCapWei":"-1"}]' }));
    assert.throws(() => parseBudgets({ SIGNER_BUDGETS: '[{"chainId":100,"dailyCapWei":"abc"}]' }));
  });

  it("parses an optional perSubjectDailyCapWei (I1) — the per-subject share of the chain's cap", () => {
    const env = { SIGNER_BUDGETS: '[{"chainId":100,"dailyCapWei":"100","perSubjectDailyCapWei":"20"}]' };
    const budgets = parseBudgets(env);
    assert.deepEqual(budgets, [{ chainId: 100, dailyCapWei: 100n, perSubjectDailyCapWei: 20n }]);
  });

  it("omits perSubjectDailyCapWei entirely from the parsed entry when absent (BudgetLedger's own default applies)", () => {
    const env = { SIGNER_BUDGETS: '[{"chainId":100,"dailyCapWei":"100"}]' };
    const budgets = parseBudgets(env);
    assert.deepEqual(budgets, [{ chainId: 100, dailyCapWei: 100n }]);
    assert.ok(!("perSubjectDailyCapWei" in budgets![0]));
  });

  it("throws when perSubjectDailyCapWei is present but not a non-negative integer string", () => {
    assert.throws(() =>
      parseBudgets({ SIGNER_BUDGETS: '[{"chainId":100,"dailyCapWei":"100","perSubjectDailyCapWei":-1}]' }),
    );
    assert.throws(() =>
      parseBudgets({ SIGNER_BUDGETS: '[{"chainId":100,"dailyCapWei":"100","perSubjectDailyCapWei":"abc"}]' }),
    );
  });
});

describe("parsePaymasters", () => {
  it("returns undefined when SIGNER_PAYMASTERS is unset", () => {
    assert.equal(parsePaymasters({}), undefined);
  });

  it("parses a single chainId -> address entry", () => {
    const env = { SIGNER_PAYMASTERS: '{"100":"0x1111111111111111111111111111111111111111"}' };
    const paymasters = parsePaymasters(env);
    assert.ok(paymasters instanceof Map);
    assert.equal(paymasters!.get(100), "0x1111111111111111111111111111111111111111");
    assert.equal(paymasters!.size, 1);
  });

  it("parses multiple chain entries", () => {
    const env = {
      SIGNER_PAYMASTERS:
        '{"100":"0x1111111111111111111111111111111111111111","8453":"0x2222222222222222222222222222222222222222"}',
    };
    const paymasters = parsePaymasters(env);
    assert.equal(paymasters!.get(100), "0x1111111111111111111111111111111111111111");
    assert.equal(paymasters!.get(8453), "0x2222222222222222222222222222222222222222");
    assert.equal(paymasters!.size, 2);
  });

  it("returns an empty (but defined) Map for an empty JSON object — configured, just no addresses yet", () => {
    const paymasters = parsePaymasters({ SIGNER_PAYMASTERS: "{}" });
    assert.ok(paymasters instanceof Map);
    assert.equal(paymasters!.size, 0);
  });

  it("throws on invalid JSON", () => {
    assert.throws(() => parsePaymasters({ SIGNER_PAYMASTERS: "{not json" }));
  });

  it("throws when SIGNER_PAYMASTERS is not a JSON object (array or primitive)", () => {
    assert.throws(() => parsePaymasters({ SIGNER_PAYMASTERS: '["0x1111111111111111111111111111111111111111"]' }));
    assert.throws(() => parsePaymasters({ SIGNER_PAYMASTERS: '"just a string"' }));
    assert.throws(() => parsePaymasters({ SIGNER_PAYMASTERS: "42" }));
    assert.throws(() => parsePaymasters({ SIGNER_PAYMASTERS: "null" }));
  });

  it("throws when a key is not a numeric chainId string", () => {
    assert.throws(() =>
      parsePaymasters({ SIGNER_PAYMASTERS: '{"gnosis":"0x1111111111111111111111111111111111111111"}' }),
    );
    assert.throws(() =>
      parsePaymasters({ SIGNER_PAYMASTERS: '{"1.5":"0x1111111111111111111111111111111111111111"}' }),
    );
  });

  it("throws when a value is not a 0x-prefixed 20-byte address", () => {
    assert.throws(() => parsePaymasters({ SIGNER_PAYMASTERS: '{"100":"not-an-address"}' }));
    assert.throws(() => parsePaymasters({ SIGNER_PAYMASTERS: '{"100":"0x1234"}' }));
    assert.throws(() => parsePaymasters({ SIGNER_PAYMASTERS: '{"100":1234}' }));
  });
});

describe("resolvePaymasterVerificationGas", () => {
  it("defaults to 80000 when SIGNER_PAYMASTER_VERIFICATION_GAS is unset", () => {
    assert.equal(DEFAULT_PAYMASTER_VERIFICATION_GAS, "80000");
    assert.equal(resolvePaymasterVerificationGas({}), 80_000n);
  });

  it("uses SIGNER_PAYMASTER_VERIFICATION_GAS when set", () => {
    assert.equal(resolvePaymasterVerificationGas({ SIGNER_PAYMASTER_VERIFICATION_GAS: "100000" }), 100_000n);
  });

  it("throws on a non-integer SIGNER_PAYMASTER_VERIFICATION_GAS", () => {
    assert.throws(() => resolvePaymasterVerificationGas({ SIGNER_PAYMASTER_VERIFICATION_GAS: "not-a-number" }));
    assert.throws(() => resolvePaymasterVerificationGas({ SIGNER_PAYMASTER_VERIFICATION_GAS: "-1" }));
    assert.throws(() => resolvePaymasterVerificationGas({ SIGNER_PAYMASTER_VERIFICATION_GAS: "1.5" }));
  });
});

describe("resolvePaymasterPostOpGas", () => {
  it("defaults to 50000 when SIGNER_PAYMASTER_POSTOP_GAS is unset", () => {
    assert.equal(DEFAULT_PAYMASTER_POSTOP_GAS, "50000");
    assert.equal(resolvePaymasterPostOpGas({}), 50_000n);
  });

  it("uses SIGNER_PAYMASTER_POSTOP_GAS when set", () => {
    assert.equal(resolvePaymasterPostOpGas({ SIGNER_PAYMASTER_POSTOP_GAS: "60000" }), 60_000n);
  });

  it("throws on a non-integer SIGNER_PAYMASTER_POSTOP_GAS", () => {
    assert.throws(() => resolvePaymasterPostOpGas({ SIGNER_PAYMASTER_POSTOP_GAS: "not-a-number" }));
    assert.throws(() => resolvePaymasterPostOpGas({ SIGNER_PAYMASTER_POSTOP_GAS: "-1" }));
    assert.throws(() => resolvePaymasterPostOpGas({ SIGNER_PAYMASTER_POSTOP_GAS: "1.5" }));
  });
});

describe("resolveAudience", () => {
  it("returns undefined when OIDC_ISSUER is unset — the SIGNER_DEV_TOKENS dev/test path stays unaffected", () => {
    assert.equal(resolveAudience({}), undefined);
    assert.equal(resolveAudience({ SIGNER_DEV_TOKENS: '{"tok":{"subject":"0x1","cls":"citizen"}}' }), undefined);
  });

  it("returns the configured audience when both OIDC_ISSUER and OIDC_AUDIENCE are set", () => {
    assert.equal(
      resolveAudience({ OIDC_ISSUER: "https://id.roebel.app", OIDC_AUDIENCE: "https://signer.roebel.app" }),
      "https://signer.roebel.app",
    );
  });

  it("refuses to start (throws) when OIDC_ISSUER is set but OIDC_AUDIENCE is not", () => {
    // Without this, jwtVerify checks only `iss` — the signer would accept ANY token that
    // issuer signs, including ID tokens minted for Nextcloud or Matrix.
    assert.throws(() => resolveAudience({ OIDC_ISSUER: "https://id.roebel.app" }), /OIDC_AUDIENCE/);
  });

  it("refuses to start when OIDC_AUDIENCE is present but empty or whitespace-only", () => {
    assert.throws(() => resolveAudience({ OIDC_ISSUER: "https://id.roebel.app", OIDC_AUDIENCE: "" }));
    assert.throws(() => resolveAudience({ OIDC_ISSUER: "https://id.roebel.app", OIDC_AUDIENCE: "   " }));
  });
});
