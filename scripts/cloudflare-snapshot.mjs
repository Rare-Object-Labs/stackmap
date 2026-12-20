#!/usr/bin/env node
// Preview or apply a verified Cloudflare route snapshot against a running StackMap.
//
//   node scripts/cloudflare-snapshot.mjs preview <snapshot.json> [baseUrl]
//   node scripts/cloudflare-snapshot.mjs apply <previewToken> <expectedInventoryRevision> [baseUrl]
//
// baseUrl defaults to http://127.0.0.1:8088. The snapshot is an operator-supplied
// export; this command never contacts Cloudflare and never handles a credential.

import { readFileSync } from 'node:fs'

const argumentList = process.argv.slice(2)
const baseUrl = (argumentList.at(-1)?.startsWith('http') ? argumentList.pop() : 'http://127.0.0.1:8088').replace(/\/+$/, '')
const [command, ...args] = argumentList

function usage() {
  console.error('usage: cloudflare-snapshot.mjs preview <snapshot.json> [baseUrl]')
  console.error('       cloudflare-snapshot.mjs apply <previewToken> <expectedInventoryRevision> [baseUrl]')
  process.exitCode = 2
}

async function request(path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok || payload.data === undefined) {
    throw new Error(payload.error?.message ?? `StackMap returned HTTP ${response.status}.`)
  }
  return payload.data
}

function printRejections(label, items) {
  for (const item of items) console.log(`${label}: ${item.hostname} ${item.originHost}:${item.originPort} - ${item.reason}`)
}

async function main() {
  if (command === 'preview') {
    const file = args[0]
    if (!file) return usage()
    const snapshot = JSON.parse(readFileSync(file, 'utf8'))
    const data = await request('/api/v1/cloudflare/snapshot/preview', { snapshot })
    console.log(`snapshot captured ${data.snapshot.capturedAt} (${data.snapshot.freshness.state}, ${data.snapshot.freshness.ageSeconds}s old)`)
    console.log(`inventory revision ${data.expectedInventoryRevision}; preview token ${data.previewToken}`)
    for (const record of data.records) {
      console.log(`${record.decision}: ${record.serviceName} <- ${record.route.hostname}`)
      console.log(`  application URL: ${record.before.applicationUrl || '(blank)'} -> ${record.after.applicationUrl || '(blank)'}`)
      console.log(`  exposure: ${record.before.exposure} -> ${record.after.exposure}`)
      console.log(`  access: ${record.access.configured}; enforcement: ${record.access.enforcement}`)
      for (const reason of record.reasons) console.log(`  - ${reason}`)
    }
    printRejections('unmatched', data.unmatched)
    printRejections('ambiguous', data.ambiguous)
    printRejections('skipped', data.skipped)
    console.log(JSON.stringify(data.summary))
    if (data.summary.updates > 0) {
      console.log(`apply with: node scripts/cloudflare-snapshot.mjs apply ${data.previewToken} ${data.expectedInventoryRevision} ${baseUrl}`)
    }
    return
  }
  if (command === 'apply') {
    const [previewToken, revision] = args
    if (!previewToken || !revision) return usage()
    const data = await request('/api/v1/cloudflare/snapshot/apply', {
      previewToken,
      expectedInventoryRevision: Number(revision),
    })
    console.log(`applied ${data.applied} service update(s) at ${data.snapshot.capturedAt}`)
    for (const item of data.appliedServices) console.log(`- ${item.serviceName}: ${item.changes.join(', ')}`)
    return
  }
  usage()
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
