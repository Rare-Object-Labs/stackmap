// @vitest-environment node
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig, parseDockerTargets } from './config.js'

describe('loadConfig', () => {
  it('uses the production database default', () => {
    expect(loadConfig({ NODE_ENV: 'production' }, 'C:\\workspace').databasePath).toBe(
      '/config/stackmap.db',
    )
  })

  it('uses a repository-local development database and accepts overrides', () => {
    expect(loadConfig({}, 'C:\\workspace').databasePath).toBe(
      path.join('C:\\workspace', '.data', 'stackmap.db'),
    )
    expect(loadConfig({ STACKMAP_DB_PATH: ':memory:', PORT: '9000' }).port).toBe(9000)
  })

  it('rejects invalid ports', () => {
    expect(() => loadConfig({ PORT: 'nope' })).toThrow(/PORT/)
  })

  it('disables Portainer import when unset and accepts HTTP or HTTPS origins for network-policy validation', () => {
    expect(loadConfig({}).portainerUrl).toBeUndefined()
    expect(loadConfig({ STACKMAP_PORTAINER_URL: 'https://portainer.example/' }).portainerUrl).toBe('https://portainer.example')
    expect(loadConfig({ STACKMAP_PORTAINER_URL: 'http://portainer.lan:9000/' }).portainerUrl).toBe('http://portainer.lan:9000')
    expect(() => loadConfig({ STACKMAP_PORTAINER_URL: 'https://user:secret@portainer.example' })).toThrow(/credentials/)
    expect(() => loadConfig({ STACKMAP_PORTAINER_URL: 'ftp://portainer.example' })).toThrow(/HTTP or HTTPS/)
    expect(() => loadConfig({ STACKMAP_PORTAINER_URL: 'not a URL' })).toThrow(/valid HTTP or HTTPS URL/)
  })

  it('parses restricted Docker targets and exposes only id and name', () => {
    const targets = loadConfig({
      STACKMAP_DOCKER_TARGETS: JSON.stringify([
        { id: 'home', name: 'Home Docker', url: 'https://docker.example:2376', token: 'server-secret' },
        { id: 'local', name: 'Local only', url: 'http://127.0.0.1:2375' },
      ]),
    }).dockerTargets

    expect(targets).toEqual([
      { id: 'home', name: 'Home Docker', url: 'https://docker.example:2376', token: 'server-secret' },
      { id: 'local', name: 'Local only', url: 'http://127.0.0.1:2375' },
    ])
    expect(loadConfig({}).dockerTargets).toEqual([])
  })

  it('rejects unsafe or malformed Docker target configuration', () => {
    const parse = (value: unknown) => loadConfig({ STACKMAP_DOCKER_TARGETS: JSON.stringify(value) })
    expect(() => loadConfig({ STACKMAP_DOCKER_TARGETS: '{' })).toThrow(/valid JSON/)
    expect(() => parse({})).toThrow(/JSON array/)
    expect(() => parse([{ id: 'Home', name: 'Home', url: 'https://docker.example' }])).toThrow(/id/)
    expect(() => parse([{ id: 'home', name: 'Home', url: 'http://docker.example' }])).toThrow(/HTTPS/)
    expect(() => parse([{ id: 'home', name: 'Home', url: 'https://docker.example/api' }])).toThrow(/path/)
    expect(() => parse([{ id: 'home', name: 'Home', url: 'https://user:pass@docker.example' }])).toThrow(/credentials/)
    expect(() => parse([
      { id: 'home', name: 'One', url: 'https://one.example' },
      { id: 'home', name: 'Two', url: 'https://two.example' },
    ])).toThrow(/unique/)
  })
})

describe('Portainer reconciliation configuration', () => {
  it('is opt-in and defaults to five minutes', () => {
    expect(loadConfig({}).portainerSync).toEqual({ enabled: false, intervalMs: 300_000 })
  })

  it('accepts an enabled sync with an origin, token, and bounded interval', () => {
    const config = loadConfig({
      STACKMAP_PORTAINER_URL: 'https://portainer.example',
      STACKMAP_PORTAINER_TOKEN: ' server-token ',
      STACKMAP_PORTAINER_SYNC_ENABLED: 'true',
      STACKMAP_PORTAINER_SYNC_INTERVAL_MS: '60000',
    })
    expect(config.portainerSync).toEqual({ enabled: true, token: 'server-token', intervalMs: 60_000 })
  })

  it('fails closed for missing credentials or invalid sync settings', () => {
    expect(() => loadConfig({ STACKMAP_PORTAINER_SYNC_ENABLED: 'true' })).toThrow(/requires/)
    expect(() => loadConfig({ STACKMAP_PORTAINER_URL: 'https://portainer.example', STACKMAP_PORTAINER_SYNC_ENABLED: 'true' })).toThrow(/requires/)
    expect(() => loadConfig({ STACKMAP_PORTAINER_SYNC_ENABLED: 'yes' })).toThrow(/true or false/)
    expect(() => loadConfig({ STACKMAP_PORTAINER_SYNC_INTERVAL_MS: '1000' })).toThrow(/INTERVAL/)
    expect(() => loadConfig({ STACKMAP_PORTAINER_SYNC_INTERVAL_MS: '86400001' })).toThrow(/INTERVAL/)
    expect(() => loadConfig({ STACKMAP_PORTAINER_TOKEN: 'x'.repeat(4097) })).toThrow(/TOKEN/)
  })
})

describe('Docker reconciliation configuration', () => {
  const targets = JSON.stringify([{ id: 'lab', name: 'Docker lab', url: 'https://docker.example' }])

  it('is opt-in and defaults to five minutes', () => {
    expect(loadConfig({}).dockerSync).toEqual({ enabled: false, intervalMs: 300_000 })
  })

  it('accepts an enabled sync with configured targets and a bounded interval', () => {
    const config = loadConfig({
      STACKMAP_DOCKER_TARGETS: targets,
      STACKMAP_DOCKER_SYNC_ENABLED: 'true',
      STACKMAP_DOCKER_SYNC_INTERVAL_MS: '60000',
    })
    expect(config.dockerSync).toEqual({ enabled: true, intervalMs: 60_000 })
  })

  it('fails closed without targets or with invalid settings', () => {
    expect(() => loadConfig({ STACKMAP_DOCKER_SYNC_ENABLED: 'true' })).toThrow(/requires/)
    expect(() => loadConfig({ STACKMAP_DOCKER_TARGETS: targets, STACKMAP_DOCKER_SYNC_ENABLED: 'yes' })).toThrow(/true or false/)
    expect(() => loadConfig({ STACKMAP_DOCKER_SYNC_INTERVAL_MS: '1000' })).toThrow(/INTERVAL/)
    expect(() => loadConfig({ STACKMAP_DOCKER_SYNC_INTERVAL_MS: '86400001' })).toThrow(/INTERVAL/)
  })
})

describe('parseDockerTargets', () => {  it('accepts HTTPS targets with optional tokens and trims names', () => {
    const targets = parseDockerTargets(JSON.stringify([
      { id: 'lab', name: ' Docker lab ', url: 'https://docker.example:2376/', token: 'server-secret' },
      { id: 'local', name: 'Local', url: 'http://127.0.0.1:2375' },
    ]))
    expect(targets).toEqual([
      { id: 'lab', name: 'Docker lab', url: 'https://docker.example:2376', token: 'server-secret' },
      { id: 'local', name: 'Local', url: 'http://127.0.0.1:2375' },
    ])
    expect(loadConfig({ STACKMAP_DOCKER_TARGETS: JSON.stringify([{ id: 'lab', name: 'Lab', url: 'https://docker.example' }]) }).dockerTargets).toHaveLength(1)
  })

  it('disables Docker discovery when unset or blank', () => {
    expect(parseDockerTargets(undefined)).toEqual([])
    expect(parseDockerTargets('   ')).toEqual([])
  })

  it('rejects malformed, duplicate, or over-capacity target lists', () => {
    expect(() => parseDockerTargets('not json')).toThrow(/valid JSON/)
    expect(() => parseDockerTargets('{}')).toThrow(/JSON array/)
    expect(() => parseDockerTargets(JSON.stringify([{ id: 'bad id', name: 'Bad', url: 'https://docker.example' }]))).toThrow(/\.id/)
    expect(() => parseDockerTargets(JSON.stringify([
      { id: 'lab', name: 'One', url: 'https://docker.example' },
      { id: 'lab', name: 'Two', url: 'https://docker.example' },
    ]))).toThrow(/unique/)
    expect(() => parseDockerTargets(JSON.stringify(Array.from({ length: 21 }, (_, index) => ({ id: `target-${index}`, name: `Target ${index}`, url: 'https://docker.example' }))))).toThrow(/at most 20/)
  })

  it('requires HTTPS for remote targets and allows plain HTTP only for literal loopback', () => {
    expect(() => parseDockerTargets(JSON.stringify([{ id: 'remote', name: 'Remote', url: 'http://docker.example' }]))).toThrow(/HTTPS/)
    expect(() => parseDockerTargets(JSON.stringify([{ id: 'remote', name: 'Remote', url: 'http://192.0.2.10:2375' }]))).toThrow(/HTTPS/)
    expect(() => parseDockerTargets(JSON.stringify([{ id: 'local', name: 'Local', url: 'http://[::1]:2375' }]))).not.toThrow()
  })

  it('rejects credentials, paths, queries, fragments, and unsupported keys', () => {
    expect(() => parseDockerTargets(JSON.stringify([{ id: 'lab', name: 'Lab', url: 'https://user:secret@docker.example' }]))).toThrow(/credentials/)
    expect(() => parseDockerTargets(JSON.stringify([{ id: 'lab', name: 'Lab', url: 'https://docker.example/engine' }]))).toThrow(/path/)
    expect(() => parseDockerTargets(JSON.stringify([{ id: 'lab', name: 'Lab', url: 'https://docker.example?token=1' }]))).toThrow(/query/)
    expect(() => parseDockerTargets(JSON.stringify([{ id: 'lab', name: 'Lab', url: 'https://docker.example#frag' }]))).toThrow(/fragment/)
    expect(() => parseDockerTargets(JSON.stringify([{ id: 'lab', name: 'Lab', url: 'https://docker.example', socket: '/var/run/docker.sock' }]))).toThrow(/unsupported keys/)
  })
})
