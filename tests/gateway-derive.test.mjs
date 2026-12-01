/**
 * Host 侧约定式派生：虚拟地址 → 索引 / 插件端口 / 转发口，以及网关口令。
 * 这几个值是跨端互认的唯一依据（对端按你的虚拟地址算出端口和口令），写死期望值防漂移。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { forwardPortOf, gatewayPortOf, gatewayTokenOf, vipIndex } from '../index.mjs'

describe('vipIndex', () => {
  it('取末段十进制', () => {
    assert.equal(vipIndex('10.126.126.1'), 1)
    assert.equal(vipIndex('10.126.126.79'), 79)
    assert.equal(vipIndex('10.126.126.254'), 254)
  })

  it('内核表里的带掩码写法也能认', () => {
    assert.equal(vipIndex('10.126.126.166/24'), 166)
    assert.equal(vipIndex('  10.126.126.9/32 '), 9)
  })

  it('非法或越界一律回 0（回 0 意味着落到网关自己的端口，不会撞上别的节点）', () => {
    assert.equal(vipIndex(''), 0)
    assert.equal(vipIndex('not-an-ip'), 0)
    assert.equal(vipIndex('10.126.126.255'), 0)
    assert.equal(vipIndex('10.126.126.256'), 0)
    assert.equal(vipIndex('10.126.126.-1'), 0)
  })

  it('只认「最后一段」：多段数字取末段（内核只会给出合法地址，这里不额外校验）', () => {
    assert.equal(vipIndex('10.126.126.1.5'), 5)
  })
})

describe('端口派生', () => {
  it('插件端口 = 37000 + 末段', () => {
    assert.equal(gatewayPortOf('10.126.126.1'), 37001)
    assert.equal(gatewayPortOf('10.126.126.79'), 37079)
  })

  it('转发口 = 37500 + 末段，与插件端口不同段', () => {
    assert.equal(forwardPortOf('10.126.126.1'), 37501)
    assert.equal(forwardPortOf('10.126.126.79'), 37579)
    assert.notEqual(forwardPortOf('10.126.126.79'), gatewayPortOf('10.126.126.79'))
  })

  it('同一虚拟地址的两种端口都只依赖末段，与前三段无关', () => {
    assert.equal(gatewayPortOf('10.1.2.7'), gatewayPortOf('10.126.126.7'))
    assert.equal(forwardPortOf('10.1.2.7'), forwardPortOf('10.126.126.7'))
  })

  it('非法地址回落到网关自身的端口（37000 / 37500）', () => {
    assert.equal(gatewayPortOf(''), 37000)
    assert.equal(forwardPortOf(''), 37500)
  })
})

describe('gatewayTokenOf', () => {
  it('同一 secret 收敛到同一把口令（base64url，43 字符，sha256）', () => {
    assert.equal(gatewayTokenOf('test-secret'), 'LiMGltQVJkf0VcLU4AzTzlC4QhPvdEuWe8YxcrMuGaw')
    assert.equal(gatewayTokenOf('test-secret').length, 43)
  })

  it('不同 secret 不派生同一把', () => {
    assert.equal(gatewayTokenOf('another-secret'), 'ibLhSefWUTVikBsopTlXFzZoDskgfAMBi-_206y7oiw')
    assert.notEqual(gatewayTokenOf('test-secret'), gatewayTokenOf('another-secret'))
  })

  it('只由 secret 决定，可重复', () => {
    assert.equal(gatewayTokenOf('s'), gatewayTokenOf('s'))
    assert.match(gatewayTokenOf('s'), /^[A-Za-z0-9_-]{43}$/u)
  })
})
