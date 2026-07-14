/**
 * payper-ai — Vercel AI SDK tools for Payper
 * ──────────────────────────────────────────
 * Drop these tools into any Vercel AI SDK agent (generateText / streamText)
 * and it can rent real GPUs and pay per second in USDG over x402 on Robinhood
 * Chain — with a single wallet, no account, no KYC.
 *
 *   import { payperTools } from "payper-ai";
 *
 *   const result = await generateText({
 *     model: openai("gpt-4o"),
 *     prompt: "Rent me an H100, budget $5",
 *     tools: payperTools({ walletKey: process.env.PAYPER_WALLET_KEY }),
 *   });
 *
 * The heavy lifting (402 → sign EIP-3009 → retry → refund) is identical to the
 * Payper MCP server and SDK; this file only wraps it as `ai` tools.
 */
import { tool } from "ai";
import { z } from "zod";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";

const DEFAULT_GATEWAY = "https://app.payperlabs.com";

const EIP3009_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

const usd = (a) => "$" + (Number(a) / 1e6).toFixed(4);

/* ── core flows (framework-agnostic, unit-testable) ── */

function makeClient({ walletKey, gateway } = {}) {
  const GATEWAY = (gateway || process.env.PAYPER_GATEWAY || DEFAULT_GATEWAY).replace(/\/$/, "");
  const KEY = walletKey || process.env.PAYPER_WALLET_KEY || "";

  const account = () => {
    if (!KEY)
      throw new Error(
        "No wallet key — set PAYPER_WALLET_KEY (or pass walletKey) to a wallet holding USDG on Robinhood Chain (chain 4663).",
      );
    return privateKeyToAccount(KEY);
  };

  async function listGpus() {
    const res = await fetch(`${GATEWAY}/api/catalog`);
    if (!res.ok) throw new Error(`catalog failed: ${res.status}`);
    const { gpus } = await res.json();
    return gpus.filter((g) => g.usdHour > 0);
  }

  async function rentGpu(gpu, maxUsd) {
    const acct = account();

    // 1. quote → 402
    const quoteRes = await fetch(`${GATEWAY}/api/rent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ gpu, maxUsd, scheme: "prepay-3009", acceptTerms: true }),
    });
    if (quoteRes.status === 503) {
      const b = await quoteRes.json().catch(() => ({}));
      throw new Error(`renting unavailable: ${b.detail || b.error || "service paused"}`);
    }
    if (quoteRes.status !== 402)
      throw new Error(`expected 402, got ${quoteRes.status}: ${await quoteRes.text()}`);
    const { accepts } = await quoteRes.json();
    const req = accepts[0];

    // 2. sign ONE EIP-3009 authorization for the full cap (gasless)
    const message = {
      from: acct.address,
      to: req.payTo,
      value: BigInt(req.totalAmount),
      validAfter: 0n,
      validBefore: BigInt(Math.floor(Date.now() / 1000) + req.validSeconds),
      nonce: generatePrivateKey(),
    };
    const signature = await acct.signTypedData({
      domain: { name: req.extra.name, version: req.extra.version, chainId: 4663, verifyingContract: req.asset },
      types: EIP3009_TYPES,
      primaryType: "TransferWithAuthorization",
      message,
    });

    // 3. retry with payment attached
    const payload = {
      scheme: "prepay-3009",
      network: req.network,
      authorizations: [
        {
          from: message.from,
          to: message.to,
          value: message.value.toString(),
          validAfter: "0",
          validBefore: message.validBefore.toString(),
          nonce: message.nonce,
          signature,
        },
      ],
    };
    const paid = await fetch(`${GATEWAY}/api/rent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(payload)).toString("base64"),
      },
      body: JSON.stringify({ gpu, maxUsd, scheme: "prepay-3009", acceptTerms: true }),
    });
    if (!paid.ok) {
      const b = await paid.json().catch(() => ({}));
      throw new Error(
        `payment rejected: ${(b.problems || []).join("; ") || b.detail || b.error || paid.status}`,
      );
    }
    return paid.json();
  }

  async function checkSession(code) {
    const res = await fetch(`${GATEWAY}/api/session/${encodeURIComponent(code)}`);
    if (res.status === 404) throw new Error("unknown access code");
    return res.json();
  }

  async function stopSession(code) {
    const res = await fetch(`${GATEWAY}/api/session/${encodeURIComponent(code)}`, { method: "DELETE" });
    if (res.status === 404) throw new Error("unknown access code");
    return res.json();
  }

  return { GATEWAY, listGpus, rentGpu, checkSession, stopSession };
}

/* ── Vercel AI SDK tools ── */

/**
 * Build the Payper tool set for a Vercel AI SDK agent.
 *
 * @param {object} [opts]
 * @param {`0x${string}`} [opts.walletKey]  Private key of a wallet holding USDG
 *        on Robinhood Chain. Falls back to process.env.PAYPER_WALLET_KEY.
 * @param {string} [opts.gateway]  Gateway URL. Falls back to
 *        process.env.PAYPER_GATEWAY, then https://app.payperlabs.com.
 * @returns tools object suitable for `tools:` in generateText / streamText.
 */
export function payperTools(opts = {}) {
  const client = makeClient(opts);

  return {
    list_gpus: tool({
      description:
        "List GPUs available to rent right now on Payper, with live per-hour prices in USD. Call this before rent_gpu.",
      inputSchema: z.object({}),
      execute: async () => {
        const gpus = await client.listGpus();
        return {
          count: gpus.length,
          gpus: gpus.map((g) => ({
            gpu: g.gpu,
            label: g.label,
            usdHour: g.usdHour,
            available: g.available,
          })),
        };
      },
    }),

    rent_gpu: tool({
      description:
        "Rent a GPU on Payper. Signs one gasless USDG payment (EIP-3009) up to maxUsd and returns an access code + connection details. You are only charged for the seconds used; the rest is refunded when you stop the session. Requires a wallet with USDG on Robinhood Chain.",
      inputSchema: z.object({
        gpu: z.string().describe('GPU slug from list_gpus, e.g. "rtx-3060" or "a100-sxm4"'),
        maxUsd: z
          .number()
          .positive()
          .describe("Maximum USDG to authorize for this session (a hard cap; unused amount is refunded)"),
      }),
      execute: async ({ gpu, maxUsd }) => {
        const s = await client.rentGpu(gpu, maxUsd);
        return {
          code: s.code,
          gpu: s.gpu,
          provider: s.provider,
          state: s.state,
          ssh: s.ssh ?? null,
          etaMinutes: s.etaMinutes ?? null,
          paid: usd(s.paidAtomic),
          tickSeconds: s.tickSeconds,
          note: "Keep the access code — it's the key to this session. You are not billed while provisioning.",
        };
      },
    }),

    check_session: tool({
      description:
        "Check a Payper GPU session by its access code: state, connection details (once ready), and how much has been spent.",
      inputSchema: z.object({
        code: z.string().describe("Access code from rent_gpu, e.g. PAY-XXXX-XXXX"),
      }),
      execute: async ({ code }) => {
        const s = await client.checkSession(code);
        return {
          code: s.code,
          state: s.state,
          gpu: s.gpu,
          ticks: `${s.ticksUsed}/${s.maxTicks}`,
          spent: usd(s.spentAtomic),
          paid: usd(s.paidAtomic),
          accessInfo: s.accessInfo ?? null,
          refundTx: s.refundTx ?? null,
        };
      },
    }),

    stop_session: tool({
      description:
        "Stop a Payper GPU session and get the unused USDG refunded to your wallet automatically.",
      inputSchema: z.object({
        code: z.string().describe("Access code of the session to stop"),
      }),
      execute: async ({ code }) => {
        const s = await client.stopSession(code);
        const refunded = (BigInt(s.paidAtomic) - BigInt(s.spentAtomic)).toString();
        return {
          code: s.code,
          state: s.state,
          spent: usd(s.spentAtomic),
          refunded: usd(refunded),
          refundTx: s.refundTx ?? null,
        };
      },
    }),
  };
}

// Also export the raw flows for non-agent use / testing.
export { makeClient };
