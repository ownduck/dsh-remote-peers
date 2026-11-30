// 通过节点 SSH 把新版插件包传到对端工作区（内置 sshd，用户 root，口令即对端共享密钥）。
import { readFileSync } from 'node:fs'
import { Client } from 'ssh2'

const host = '192.168.130.24'
const port = 36400
const password = 'DrNlAjQ6zZfop8kzlxdBtffsEbehN2kwADIp9M8ksI0'
const local = 'F:\\data\\dev\\ai\\lianchuan\\vertax-new\\work\\dsh-remote-peers\\dist\\dsh-remote-peers-0.3.160.zip'
const remoteDir = '/C:/Users/Administrator/Documents/vertax-work/default-workspace'
const remoteName = 'dsh-remote-peers-0.3.160.zip'

const connect = (username) => new Promise((resolve, reject) => {
  const client = new Client()
  client.on('ready', () => resolve(client))
  client.on('error', reject)
  client.connect({ host, port, username, password, readyTimeout: 15000 })
})

let client
for (const username of ['root', 'Administrator']) {
  try {
    client = await connect(username)
    console.log('SSH 登录成功:', username)
    break
  } catch (error) {
    console.log(`SSH 登录 ${username} 失败: ${error.message}`)
  }
}
if (client === undefined) throw new Error('两种用户名都登不上')

await new Promise((resolve, reject) => {
  client.sftp((error, sftp) => {
    if (error) { reject(error); return }
    sftp.fastPut(local, `${remoteDir}/${remoteName}`, (failure, bytes) => {
      if (failure) { reject(failure); return }
      console.log('已上传', remoteName, bytes, '字节')
      sftp.stat(`${remoteDir}/${remoteName}`, (statError, stats) => {
        console.log('对端确认大小:', statError ? statError.message : stats.size)
        resolve()
      })
    })
  })
})

client.end()
process.exit(0)
