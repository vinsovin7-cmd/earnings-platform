// api/payout-settle.js
// Vercel serverless function: server-side automated payout settlement.
//
// Reads WALLETPAYOUT_MNEMONIC from server environment (never exposed to the
// client), derives the hot wallet, signs a real TON transfer to the master
// wallet, and broadcasts it on-chain via toncenter.com. The client
// (payoutEngine.ts) calls this endpoint, so no client-side wallet popup is
// required for automated settlements.
//
// Required Vercel env var:
//   WALLETPAYOUT_MNEMONIC — 24-word mnemonic of the backend hot wallet

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const mnemonic = process.env.WALLETPAYOUT_MNEMONIC;
  const MASTER_WALLET_ADDRESS = 'UQBLz9rXlNtlzVUMuUHosRBTpUWqfoXQ8WTkyAgtbSVlbnBJ';
  const TONCENTER_API = 'https://toncenter.com/api/v2';

  if (!mnemonic) {
    // Dev fallback: mnemonic not configured, return simulated success so the
    // client flow still works without a live hot wallet.
    return res.status(200).json({
      success: true,
      simulated: true,
      message: 'WALLETPAYOUT_MNEMONIC not configured; payout simulated',
    });
  }

  try {
    const { amountUsdt, targetAddress } = req.body || {};
    if (!amountUsdt || !targetAddress) {
      return res.status(400).json({ error: 'amountUsdt and targetAddress are required' });
    }

    // Lazy-load ESM-only TON SDKs (safe under a CommonJS Vercel handler).
    const { mnemonicToPrivateKey } = await import('@ton/crypto');
    const { Address, internal, toNano, WalletContractV4 } = await import('@ton/ton');

    // 1) Derive hot wallet key pair from the server mnemonic.
    const words = Array.isArray(mnemonic) ? mnemonic : String(mnemonic).trim().split(/\s+/);
    const keyPair = await mnemonicToPrivateKey(words);

    // 2) Build hot wallet contract (v4r2) from the public key.
    const hotWallet = WalletContractV4.create({
      workchain: 0,
      publicKey: Buffer.from(keyPair.publicKey, 'hex'),
    });

    // 3) Fetch the current seqno from toncenter.
    const seqnoRes = await fetch(
      `${TONCENTER_API}/getWalletInformation?address=${encodeURIComponent(hotWallet.address.toString())}`
    );
    const seqnoJson = await seqnoRes.json();
    const info = (seqnoJson && seqnoJson.result) || seqnoJson || {};
    const seqno = typeof info.seqno === 'number' ? info.seqno : 0;
    let dest;
    try { dest = Address.parse(String(targetAddress)); } catch (e) { dest = Address.parse(MASTER_WALLET_ADDRESS); }

    // 4) Build, sign and prepare the transfer to the master wallet.
    const transfer = await hotWallet.createTransfer({
      seqno,
      secretKey: Buffer.from(keyPair.secretKey),
      messages: [
        internal({
          to: dest,
          value: toNano(String(amountUsdt)),
          body: 'Payout settlement',
        }),
      ],
    });

    // 5) Serialize to BOC and broadcast on-chain.
    const boc = transfer.endCell().toBoc();
    const bocBase64 = boc.toString('base64');

    const sendRes = await fetch(`${TONCENTER_API}/sendBoc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ boc: bocBase64 }),
    });
    const sendJson = await sendRes.json();

    if (!sendRes.ok || sendJson.ok === false) {
      throw new Error(`toncenter sendBoc failed (${sendRes.status}): ${JSON.stringify(sendJson)}`);
    }

    return res.status(200).json({
      success: true,
      txHash: (sendJson.result && sendJson.result.hash) || sendJson.boc || sendJson.tx_hash || sendJson.hash || null,
      amountUsdt,
      targetAddress: dest.toString(),
      from: hotWallet.address.toString(),
      seqno,
    });
  } catch (error) {
    console.error('[payout-settle] error:', error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
