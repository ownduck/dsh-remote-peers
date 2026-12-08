/**
 * Host 侧约定式派生：虚拟地址 → 索引 / 各类端口 / 转发口，以及网关口令。
 * 这几个值是跨端互认的唯一依据（对端按你的虚拟地址算出端口和口令），写死期望值防漂移。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { forwardPortOf, gatewayPortOf, gatewayTokenOf, splitNodeLabel, sshForwardPortOf, sshListenPortOf, syncForwardPortOf, syncPortOf, vipIndex } from '../index.mjs'

describe('splitNodeLabel', () => {
  it('拆出名字与端类型，名字不含标记', () => {
    assert.deepEqual(splitNodeLabel('WUXIAO@desktop'), { name: 'WUXIAO', kind: 'desktop' })
    assert.deepEqual(splitNodeLabel('Pixel7@mobile'), { name: 'Pixel7', kind: 'mobile' })
  })

  it('没有标记就是未知，名字原样保留', () => {
    assert.deepEqual(splitNodeLabel('DESKTOP-0R13E8Q'), { name: 'DESKTOP-0R13E8Q', kind: 'unknown' })
    assert.deepEqual(splitNodeLabel(''), { name: '', kind: 'unknown' })
  })

  it('标记不认识也当未知，整串仍是名字', () => {
    assert.deepEqual(splitNodeLabel('vm01@server'), { name: 'vm01@server', kind: 'unknown' })
    assert.deepEqual(splitNodeLabel('box@'), { name: 'box@', kind: 'unknown' })
  })

  it('只按最后一个 @ 切，名字里本来带 @ 不会被误拆', () => {
    assert.deepEqual(splitNodeLabel('user@host@mobile'), { name: 'user@host', kind: 'mobile' })
  })
})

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

  it('非法或越界直接报错：端口是约定出来的，宁可启动失败也不猜一个号', () => {
    for (const bad of ['', 'not-an-ip', '10.126.126.255', '10.126.126.256', '10.126.126.-1']) {
      assert.throws(() => vipIndex(bad), /虚拟地址不合法/u)
    }
  })

  it('四段 IPv4 才认；段数不对一律报错，不再退化成末段数字', () => {
    assert.equal(vipIndex('10.126.126.1/24'), 1)
    assert.throws(() => vipIndex('10.126.126.1.5'), /虚拟地址不合法/u)
  })
})

describe('端口派生', () => {
  it('插件端口 = 20000 + 末段', () => {
    assert.equal(gatewayPortOf('10.126.126.1'), 20001)
    assert.equal(gatewayPortOf('10.126.126.79'), 20079)
  })

  it('SSH、同步、三种转发口各占一段，同一虚拟地址互不相同', () => {
    const vip = '10.126.126.79'
    assert.equal(sshListenPortOf(vip), 20379)
    assert.equal(syncPortOf(vip), 20679)
    assert.equal(forwardPortOf(vip), 20979)
    assert.equal(sshForwardPortOf(vip), 21279)
    assert.equal(syncForwardPortOf(vip), 21579)
    const all = new Set([gatewayPortOf(vip), sshListenPortOf(vip), syncPortOf(vip), forwardPortOf(vip), sshForwardPortOf(vip), syncForwardPortOf(vip)])
    assert.equal(all.size, 6)
  })

  it('同一虚拟地址的端口都只依赖末段，与前三段无关', () => {
    assert.equal(gatewayPortOf('10.1.2.7'), gatewayPortOf('10.126.126.7'))
    assert.equal(forwardPortOf('10.1.2.7'), forwardPortOf('10.126.126.7'))
    assert.equal(syncPortOf('10.1.2.7'), syncPortOf('10.126.126.7'))
  })

  it('段内两端（0 与 254）都落在自己那一段里，不漏到相邻段', () => {
    const segment = [
      [gatewayPortOf, 20000],
      [sshListenPortOf, 20300],
      [syncPortOf, 20600],
      [forwardPortOf, 20900],
      [sshForwardPortOf, 21200],
      [syncForwardPortOf, 21500],
    ]
    for (const [fn, base] of segment) {
      assert.equal(fn('10.126.126.0'), base)
      assert.equal(fn('10.126.126.254'), base + 254)
      assert.throws(() => fn('10.126.126.255'), /虚拟地址不合法/u)
    }
  })

  it('非法地址一律报错，没有兜底号', () => {
    for (const fn of [gatewayPortOf, sshListenPortOf, syncPortOf, forwardPortOf, sshForwardPortOf, syncForwardPortOf]) {
      assert.throws(() => fn(''), /虚拟地址不合法/u)
    }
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
