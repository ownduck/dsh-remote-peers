/**
 * SFTP 路径规则：客户端这一侧唯一做「路径把关」的地方。
 * 这里错一步，要么把本机路径发给对端、要么让 `..` 绕出去，所以逐条钉住期望值。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { joinSftpPath, normalizeSftpSegments, sftpEntryOf, sftpParentOf, sftpPathOf, toolSftpPath } from '../index.mjs'

describe('normalizeSftpSegments', () => {
  it('折叠重复分隔符与当前目录', () => {
    assert.equal(normalizeSftpSegments('/a//b/./c'), '/a/b/c')
    assert.equal(normalizeSftpSegments('//a'), '/a')
  })

  it('`..` 只在段内回退，不会把根退穿', () => {
    assert.equal(normalizeSftpSegments('/a/../b'), '/b')
    assert.equal(normalizeSftpSegments('/../..'), '/')
    assert.equal(normalizeSftpSegments('/a/b/../../..'), '/')
  })

  it('根与盘符根仍是自己的形状', () => {
    assert.equal(normalizeSftpSegments('/'), '/')
    assert.equal(normalizeSftpSegments('C:/'), 'C:/')
  })

  it('盘符只在开头保留，且盘符内的 `..` 也不会退到盘符之上', () => {
    assert.equal(normalizeSftpSegments('C:/Users/../Windows'), 'C:/Windows')
    assert.equal(normalizeSftpSegments('C:/../x'), 'C:/x')
  })
})

describe('sftpPathOf', () => {
  it('相对路径一律挂到虚拟根下', () => {
    assert.equal(sftpPathOf('readme.txt'), '/readme.txt')
    assert.equal(sftpPathOf('sub/note.txt'), '/sub/note.txt')
  })

  it('反斜杠换成正斜杠（面板可能把 Windows 写法直接递进来）', () => {
    assert.equal(sftpPathOf('\\sub\\note.txt'), '/sub/note.txt')
    assert.equal(sftpPathOf('C:\\Windows\\Temp'), 'C:/Windows/Temp')
  })

  it('盘符绝对路径保持绝对', () => {
    assert.equal(sftpPathOf('C:/Windows'), 'C:/Windows')
    assert.equal(sftpPathOf('d:/data/../out'), 'd:/out')
  })

  it('首尾空白与被 `..` 绕出的写法都归一', () => {
    assert.equal(sftpPathOf('  /sub  '), '/sub')
    assert.equal(sftpPathOf('/sub/../../etc'), '/etc')
  })

  it('空路径与含 NUL 的路径直接拒绝，并带上可分辨的错误码', () => {
    for (const bad of ['', '   ', '/a\u0000b']) {
      assert.throws(() => sftpPathOf(bad), (error) => error.code === 'ssh/sftp-bad-path')
    }
  })
})

describe('toolSftpPath', () => {
  const winHome = 'C:\\Users\\me\\Documents\\vertax-work\\default-workspace'
  const posixHome = '/home/me/work'

  it('带盘符的当 Windows 绝对路径，原样保留', () => {
    assert.equal(toolSftpPath('C:\\Windows\\Temp\\a.exe', winHome), 'C:/Windows/Temp/a.exe')
    assert.equal(toolSftpPath('D:/data/x', posixHome), 'D:/data/x')
  })

  it('开头斜杠在 Unix 端就是绝对路径', () => {
    assert.equal(toolSftpPath('/var/log/a.log', posixHome), '/var/log/a.log')
    assert.equal(toolSftpPath('/', posixHome), '/')
  })

  it('开头斜杠在 Windows 端按默认工作区所在盘补盘符', () => {
    assert.equal(toolSftpPath('/Users/Administrator/Desktop/a.exe', winHome), 'C:/Users/Administrator/Desktop/a.exe')
    assert.equal(toolSftpPath('/', winHome), 'C:/')
  })

  it('既没盘符也没开头斜杠才是相对，落在默认工作区下', () => {
    assert.equal(toolSftpPath('a.exe', winHome), '/a.exe')
    assert.equal(toolSftpPath('out\\a.txt', posixHome), '/out/a.txt')
  })

  it('`..` 在相对写法里退不出默认工作区这一层', () => {
    assert.equal(toolSftpPath('../a.exe', winHome), '/a.exe')
  })

  it('空路径与含 NUL 的路径照样拒绝', () => {
    for (const bad of ['', '  ', '/a\u0000b']) {
      assert.throws(() => toolSftpPath(bad, winHome), (error) => error.code === 'ssh/sftp-bad-path')
    }
  })
})

describe('sftpParentOf', () => {
  it('根与盘符根的上一层都是根', () => {
    assert.equal(sftpParentOf('/'), '/')
    assert.equal(sftpParentOf('C:/'), '/')
    assert.equal(sftpParentOf('C:'), '/')
  })

  it('一层与多层都只退一段', () => {
    assert.equal(sftpParentOf('/a'), '/')
    assert.equal(sftpParentOf('/a/b'), '/a')
    assert.equal(sftpParentOf('/a/b/c'), '/a/b')
  })

  it('盘符下的第一层回到盘符根', () => {
    assert.equal(sftpParentOf('C:/Windows'), 'C:/')
    assert.equal(sftpParentOf('C:/Windows/Temp'), 'C:/Windows')
  })
})

describe('joinSftpPath', () => {
  it('根与盘符根不产生双分隔符', () => {
    assert.equal(joinSftpPath('/', 'a'), '/a')
    assert.equal(joinSftpPath('C:/', 'a'), 'C:/a')
  })

  it('普通目录补一条分隔符', () => {
    assert.equal(joinSftpPath('/a', 'b'), '/a/b')
    assert.equal(joinSftpPath('C:/Users', 'me'), 'C:/Users/me')
  })
})

describe('sftpEntryOf', () => {
  it('目录按 mode 高位认出来（0o040000）', () => {
    const entry = sftpEntryOf('/', { filename: 'sub', attrs: { mode: 0o040755, size: 0, mtime: 1764000000 } })
    assert.equal(entry.name, 'sub')
    assert.equal(entry.path, '/sub')
    assert.equal(entry.directory, true)
  })

  it('文件按 mode 高位认出来（0o100000）', () => {
    const entry = sftpEntryOf('/sub', { filename: 'note.txt', attrs: { mode: 0o100644, size: 17, mtime: 1764000000 } })
    assert.equal(entry.path, '/sub/note.txt')
    assert.equal(entry.directory, false)
    assert.equal(entry.size, 17)
  })

  it('mtime 从秒换成毫秒（面板按毫秒排时间）', () => {
    const entry = sftpEntryOf('/', { filename: 'a', attrs: { mode: 0o100644, size: 1, mtime: 1764000000 } })
    assert.equal(entry.mtime, 1_764_000_000_000)
  })

  it('对端没给 attrs 时不炸，按「未知文件」算', () => {
    const entry = sftpEntryOf('/', { filename: 'ghost' })
    assert.equal(entry.name, 'ghost')
    assert.equal(entry.path, '/ghost')
    assert.equal(entry.directory, false)
    assert.equal(entry.size, 0)
    assert.equal(entry.mtime, 0)
  })

  it('符号链接（0o120000）不算目录，避免浏览器把它当文件夹点进去', () => {
    const entry = sftpEntryOf('/', { filename: 'link', attrs: { mode: 0o120777, size: 11, mtime: 1764000000 } })
    assert.equal(entry.directory, false)
  })
})
