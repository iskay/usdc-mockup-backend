import express from 'express'
import cors from 'cors'
import dotenv from 'dotenv'
import fs from 'fs'
import path from 'path'
import fetch from 'node-fetch'
import protobuf from 'protobufjs/light.js'
import Long from 'long'
import { bech32 } from 'bech32'
import { TxBody, AuthInfo, SignerInfo, ModeInfo, Fee, TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx.js'
import { Any } from 'cosmjs-types/google/protobuf/any.js'

dotenv.config()

const app = express()
app.use(cors())
app.use(express.json())

const PORT = process.env.PORT || 8080
const NOBLE_LCD_BASE = process.env.NOBLE_LCD_BASE
const NOBLE_CHANNEL_ID = process.env.NOBLE_CHANNEL_ID || 'channel-136'
const MIN_UUSDC_FOR_REG = Number(process.env.MIN_UUSDC_FOR_REG || 20000)
const CHECK_INTERVAL_MS = Number(process.env.CHECK_INTERVAL_MS || 60000)
const STALE_MS = Number(process.env.STALE_MS || 24 * 60 * 60 * 1000)
const DATA_FILE = process.env.DATA_FILE || './data/tracked.json'
const NOBLE_FALLBACK = process.env.NOBLE_FALLBACK || ''
const NOBLE_REG_GAS = Number(process.env.NOBLE_REG_GAS || 125000)
const NOBLE_REG_FEE = String(process.env.NOBLE_REG_FEE || '12500')

// 0x Gasless API Configuration
const ZEROEX_API_KEY = process.env.ZEROEX_API_KEY
const ZEROEX_BASE_URL = process.env.ZEROEX_BASE_URL || 'https://api.0x.org/gasless'

if (!NOBLE_LCD_BASE) {
  console.error('NOBLE_LCD_BASE env is required')
  process.exit(1)
}

// Simple JSON file store
const ensureDataDir = () => {
  const dir = path.dirname(DATA_FILE)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
}

const readStore = () => {
  try {
    if (!fs.existsSync(DATA_FILE)) return { items: [] }
    const txt = fs.readFileSync(DATA_FILE, 'utf8')
    return JSON.parse(txt)
  } catch {
    return { items: [] }
  }
}

const writeStore = (data) => {
  ensureDataDir()
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8')
}

const now = () => Date.now()

const log = (msg, extra) => {
  const ts = new Date().toISOString()
  if (extra) console.log(`[${ts}] ${msg}`, extra)
  else console.log(`[${ts}] ${msg}`)
}

// Check 0x API key after log function is defined
if (!ZEROEX_API_KEY) {
  log('Warning: ZEROEX_API_KEY not set - gasless features will be disabled')
}

// Helpers: Noble queries
async function fetchForwardingAddress(recipient, fallbackParam) {
  const fallback = (typeof fallbackParam === 'string' && fallbackParam.length > 0)
    ? fallbackParam
    : (process.env.NOBLE_FALLBACK || "")
  const url = fallback
    ? `${NOBLE_LCD_BASE}/noble/forwarding/v1/address/${NOBLE_CHANNEL_ID}/${recipient}/${fallback}`
    : `${NOBLE_LCD_BASE}/noble/forwarding/v1/address/${NOBLE_CHANNEL_ID}/${recipient}/` // trailing slash is essential here to avoid 501 error
  console.log(`Fetching forwarding address from ${url}`)
  const res = await fetch(url)
  if (!res.ok) throw new Error(`LCD forwarding query failed: ${res.status}`)
  return await res.json()
}

async function fetchBalances(address) {
  const url = `${NOBLE_LCD_BASE}/cosmos/bank/v1beta1/balances/${address}`
  const res = await fetch(url)
  if (!res.ok) throw new Error(`LCD balances query failed: ${res.status}`)
  return await res.json()
}

function getUusdcAmount(balancesJson) {
  const arr = Array.isArray(balancesJson?.balances) ? balancesJson.balances : []
  const found = arr.find((b) => b.denom === 'uusdc')
  return found ? Number(found.amount || 0) : 0
}

// Placeholder registration stub
async function registerForwarder(record) {
  try {
    log(`Attempting signerless registration for ${record.address}`)

    // Build protobuf types dynamically using Root and namespace (matching working usdc.delivery implementation)
    const root = new protobuf.Root()
    const ns = root.define('noble.forwarding.v1')
    const ForwardingPubKey = new protobuf.Type('ForwardingPubKey')
      .add(new protobuf.Field('key', 1, 'bytes'))
    ns.add(ForwardingPubKey)
    const MsgRegisterAccount = new protobuf.Type('MsgRegisterAccount')
      .add(new protobuf.Field('signer', 1, 'string'))
      .add(new protobuf.Field('recipient', 2, 'string'))
      .add(new protobuf.Field('channel', 3, 'string'))
      .add(new protobuf.Field('fallback', 4, 'string'))
    ns.add(MsgRegisterAccount)

    // Decode noble bech32 address to raw 20 bytes for ForwardingPubKey
    const decoded = bech32.decode(record.address)
    const raw = bech32.fromWords(decoded.words)
    const rawBytes = new Uint8Array(raw)
    if (rawBytes.length !== 20) throw new Error('Invalid noble address bytes length')

    // Message (using the same pattern as working usdc.delivery implementation)
    const msg = MsgRegisterAccount.create({
      signer: record.address,
      recipient: record.recipient,
      channel: record.channel || NOBLE_CHANNEL_ID,
      fallback: record.fallback || NOBLE_FALLBACK,
    })
    const msgBytes = MsgRegisterAccount.encode(msg).finish()
    const msgAny = Any.fromPartial({ typeUrl: '/noble.forwarding.v1.MsgRegisterAccount', value: msgBytes })

    const bodyBytes = TxBody.encode(TxBody.fromPartial({ messages: [msgAny], memo: '' })).finish()

    const pkBytes = ForwardingPubKey.encode({ key: rawBytes }).finish()
    const pkAny = Any.fromPartial({ typeUrl: '/noble.forwarding.v1.ForwardingPubKey', value: pkBytes })
    const modeInfo = ModeInfo.fromPartial({ single: { mode: 1 } })
    const signerInfo = SignerInfo.fromPartial({ publicKey: pkAny, modeInfo, sequence: Long.UZERO })
    const fee = Fee.fromPartial({ gasLimit: Long.fromNumber(NOBLE_REG_GAS), amount: [{ denom: 'uusdc', amount: NOBLE_REG_FEE }] })
    const authInfoBytes = AuthInfo.encode(AuthInfo.fromPartial({ signerInfos: [signerInfo], fee })).finish()
    const txRawBytes = TxRaw.encode(TxRaw.fromPartial({ bodyBytes, authInfoBytes, signatures: [new Uint8Array()] })).finish()

    // Broadcast via LCD
    const txBase64 = Buffer.from(txRawBytes).toString('base64')
    const url = `${NOBLE_LCD_BASE}/cosmos/tx/v1beta1/txs`
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tx_bytes: txBase64, mode: 'BROADCAST_MODE_SYNC' }),
    })
    const j = await res.json()
    const code = j?.tx_response?.code
    const rawLog = (j?.tx_response?.raw_log || '').toString().toLowerCase()
    const ok = code === 0 || rawLog.includes('already registered')
    log(`Broadcast response for ${record.address}: code=${code} ok=${ok}`)
    if (!ok) throw new Error(`broadcast failed: ${rawLog || code}`)
    return { ok: true, txhash: j?.tx_response?.txhash }
  } catch (e) {
    log(`Registration failed for ${record.address}`, e)
    return { ok: false, error: e?.message || String(e) }
  }
}

// API: track new address
app.post('/api/track', async (req, res) => {
  try {
    const { address, recipient, channel } = req.body || {}
    if (!address || typeof address !== 'string') {
      return res.status(400).json({ error: 'address is required' })
    }
    if (!recipient || typeof recipient !== 'string') {
      return res.status(400).json({ error: 'recipient (Namada bech32) is required' })
    }

    const store = readStore()
    const existingIdx = store.items.findIndex((i) => i.address === address)

    // Immediate exists check to short-circuit
    let exists = false
    try {
      const fwd = await fetchForwardingAddress(recipient, NOBLE_FALLBACK)
      exists = Boolean(fwd?.exists)
      log(`Forwarding exists check for ${recipient}: ${exists}`)
    } catch (e) {
      log(`Forwarding exists check failed for ${recipient}: ${e?.message || e}`)
    }

    if (exists) {
      log(`Track request ignored; already registered: ${address}`)
      return res.json({ tracked: false, reason: 'already_registered' })
    }

    const record = {
      address,
      recipient,
      channel: channel || NOBLE_CHANNEL_ID,
      fallback: NOBLE_FALLBACK,
      createdAt: now(),
      lastCheckedAt: 0,
      status: 'pending',
    }

    if (existingIdx >= 0) {
      store.items[existingIdx] = record
      log(`Updated tracked address: ${address}`)
    } else {
      store.items.push(record)
      log(`Added tracked address: ${address}`)
    }
    writeStore(store)
    return res.json({ tracked: true })
  } catch (e) {
    log('POST /api/track error', e)
    return res.status(500).json({ error: 'internal_error' })
  }
})

// API: check if tracked
app.get('/api/tracked/:address', (req, res) => {
  try {
    const { address } = req.params
    const store = readStore()
    const record = store.items.find((i) => i.address === address)
    return res.json({ tracked: Boolean(record), record })
  } catch (e) {
    return res.status(500).json({ error: 'internal_error' })
  }
})

// Health endpoint
app.get('/health', (req, res) => {
  try {
    const store = readStore()
    return res.json({
      ok: true,
      time: new Date().toISOString(),
      config: {
        NOBLE_LCD_BASE,
        NOBLE_CHANNEL_ID,
        MIN_UUSDC_FOR_REG,
        CHECK_INTERVAL_MS,
        STALE_MS,
        ZEROEX_ENABLED: Boolean(ZEROEX_API_KEY),
        ZEROEX_BASE_URL
      },
      trackedCount: (store?.items || []).length,
    })
  } catch (e) {
    return res.status(500).json({ ok: false })
  }
})

// 0x Gasless API Proxy Routes
// Helper function for 0x API calls
async function proxyToZeroEx(endpoint, method = 'GET', body = null) {
  if (!ZEROEX_API_KEY) {
    throw new Error('0x API key not configured')
  }
  
  const url = `${ZEROEX_BASE_URL}${endpoint}`
  const headers = {
    '0x-api-key': ZEROEX_API_KEY,
    '0x-version': 'v2',
    'Content-Type': 'application/json'
  }
  
  const options = { method, headers }
  if (body) {
    options.body = JSON.stringify(body)
  }
  
  log(`Proxying ${method} to 0x: ${endpoint}`)
  const response = await fetch(url, options)
  
  if (!response.ok) {
    const errorText = await response.text()
    log(`0x API error: ${response.status} - ${errorText}`)
    throw new Error(`0x API error: ${response.status} - ${errorText}`)
  }
  
  return response.json()
}

// GET /api/gasless/price
app.get('/api/gasless/price', async (req, res) => {
  try {
    const { searchParams } = new URL(req.url, `http://localhost:${PORT}`)
    const endpoint = `/price?${searchParams.toString()}`
    
    const result = await proxyToZeroEx(endpoint)
    res.json(result)
  } catch (e) {
    log('GET /api/gasless/price error', e)
    res.status(500).json({ error: 'gasless_price_failed', message: e.message })
  }
})

// GET /api/gasless/quote
app.get('/api/gasless/quote', async (req, res) => {
  try {
    const { searchParams } = new URL(req.url, `http://localhost:${PORT}`)
    const endpoint = `/quote?${searchParams.toString()}`
    
    const result = await proxyToZeroEx(endpoint)
    res.json(result)
  } catch (e) {
    log('GET /api/gasless/quote error', e)
    res.status(500).json({ error: 'gasless_quote_failed', message: e.message })
  }
})

// POST /api/gasless/submit
app.post('/api/gasless/submit', async (req, res) => {
  try {
    const body = req.body
    const result = await proxyToZeroEx('/submit', 'POST', body)
    res.json(result)
  } catch (e) {
    log('POST /api/gasless/submit error', e)
    res.status(500).json({ error: 'gasless_submit_failed', message: e.message })
  }
})

// GET /api/gasless/status/:tradeHash
app.get('/api/gasless/status/:tradeHash', async (req, res) => {
  try {
    const { tradeHash } = req.params
    const endpoint = `/status/${tradeHash}`
    
    const result = await proxyToZeroEx(endpoint)
    res.json(result)
  } catch (e) {
    log('GET /api/gasless/status error', e)
    res.status(500).json({ error: 'gasless_status_failed', message: e.message })
  }
})

// Scheduler
async function runCheckCycle() {
  const store = readStore()
  if (!Array.isArray(store.items) || store.items.length === 0) return

  for (const record of [...store.items]) {
    try {
      const age = now() - record.createdAt
      if (age > STALE_MS) {
        // prune stale
        store.items = store.items.filter((i) => i.address !== record.address)
        log(`Pruned stale address: ${record.address}`)
        continue
      }

      log(`Checking address: ${record.address}`)
      record.lastCheckedAt = now()

      // exists check (recipient-bound)
      const fwd = await fetchForwardingAddress(record.recipient, record.fallback)
      const exists = Boolean(fwd?.exists)
      if (exists) {
        store.items = store.items.filter((i) => i.address !== record.address)
        log(`Already registered, removing: ${record.address}`)
        continue
      }

      const balances = await fetchBalances(record.address)
      const uusdc = getUusdcAmount(balances)
      const eligible = uusdc >= MIN_UUSDC_FOR_REG
      log(`Eligibility for ${record.address}: uusdc=${uusdc} eligible=${eligible}`)

      if (eligible) {
        const res = await registerForwarder(record)
        if (res.ok) {
          // Remove after successful registration
          store.items = store.items.filter((i) => i.address !== record.address)
          log(`Registered (or already registered), removed from tracking: ${record.address}`)
        }
      }
    } catch (e) {
      log(`Error while checking ${record.address}`, e)
    }
  }

  writeStore(store)
}

setInterval(() => { void runCheckCycle() }, CHECK_INTERVAL_MS)

app.listen(PORT, () => {
  log(`usdc-mockup-backend listening on port ${PORT}`)
  log(`Noble LCD: ${NOBLE_LCD_BASE}`)
  log(`Channel: ${NOBLE_CHANNEL_ID}`)
  log('Triggering initial scheduler run...')
  void runCheckCycle()
})


