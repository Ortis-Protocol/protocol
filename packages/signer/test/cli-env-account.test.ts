import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveAccountConfig } from "../src/cli-env.js";
import { KERNEL_DEFAULTS } from "../src/kernel.js";

describe("resolveAccountConfig", () => {
  it("defaults every field to the Kernel v3.1 pins", () => {
    assert.deepEqual(resolveAccountConfig({}), KERNEL_DEFAULTS);
  });

  it("overrides individual fields from SIGNER_ACCOUNT_* / SIGNER_ENTRYPOINT", () => {
    const config = resolveAccountConfig({
      SIGNER_ACCOUNT_FACTORY: "0x1111111111111111111111111111111111111111",
      SIGNER_ENTRYPOINT: "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
    });
    assert.equal(config.factory, "0x1111111111111111111111111111111111111111");
    assert.equal(config.entryPoint, "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108");
    assert.equal(config.implementation, KERNEL_DEFAULTS.implementation);
    assert.equal(config.validator, KERNEL_DEFAULTS.validator);
    assert.equal(config.salt, KERNEL_DEFAULTS.salt);
  });

  it("accepts a custom 32-byte SIGNER_ACCOUNT_SALT", () => {
    const salt = `0x${"00".repeat(31)}05`;
    assert.equal(resolveAccountConfig({ SIGNER_ACCOUNT_SALT: salt }).salt, salt);
  });

  it("rejects a malformed address instead of silently ignoring it", () => {
    assert.throws(() => resolveAccountConfig({ SIGNER_ACCOUNT_FACTORY: "not-an-address" }), /SIGNER_ACCOUNT_FACTORY/);
    assert.throws(() => resolveAccountConfig({ SIGNER_ENTRYPOINT: "0x1234" }), /SIGNER_ENTRYPOINT/);
    assert.throws(() => resolveAccountConfig({ SIGNER_ACCOUNT_SALT: "0xzz" }), /SIGNER_ACCOUNT_SALT/);
  });

  it("treats whitespace-only values as malformed, not as unset", () => {
    // The Phase A follow-ups recorded this exact trap for
    // SIGNER_RESOURCE_URL: a whitespace value silently disabling a feature.
    // Address config must fail loudly instead.
    assert.throws(() => resolveAccountConfig({ SIGNER_ACCOUNT_VALIDATOR: "   " }), /SIGNER_ACCOUNT_VALIDATOR/);
  });
});
