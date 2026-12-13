# 推送 dsh-voice-standby 到 GitHub —— 你要做的两步

## 第 1 步：把公钥加到 GitHub 账户

打开这个页面：

**https://github.com/settings/ssh/new**

填三个框：

| 框 | 填什么 |
| --- | --- |
| Title | `dsh-voice-standby` （随便起，能认出来就行） |
| Key | 见下面，一整行复制过去 |
| Key type | `Authentication Key` |

公钥内容（一整行，从 `ssh-ed25519` 到结尾）：

```
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN3hp5aO2GaYXlI0l89DMLOQOmN+7EFBCbURAWXew9R3 dsh-voice-standby@YANG
```

密钥指纹（用来核对有没有贴错）：

```
SHA256:rAs7g1yU2OCiy9YbOncdi+C3UO/df26bCFi7kYuG7gg
```

**私钥不用你管** —— 它在 `C:\Users\YANGJiahao\.ssh\id_ed25519_dsh_voice`，
留在本机，永远不外传。

---

## 第 2 步：确认你的 GitHub 用户名

我按 git 里的 `user.name` 猜的是 **Yang-954**，所以 remote 设成了：

```
git@github.com:Yang-954/dsh-voice-standby.git
```

如果你 GitHub 上的用户名不是这个，告诉我，我改。

---

## 第 3 步：建仓库 + 推送

**GitHub 上先建一个空仓库**（不要勾 README / .gitignore / license）：

**https://github.com/new**

- Repository name: `dsh-voice-standby`
- Public（你选过 Public）

建完告诉我，我执行推送。

或者你想自己推，在仓库目录里跑：

```powershell
cd D:\Ubuntu\DeepSeekHarness\packages\dsh-voice-standby
git push -u origin main
```

---

## 推送后的收尾

仓库上去之后，`lib/model-manager.js` 里的 `REMOTE_ENABLED` 改成 `true`，
「修复模型」就能从 git 仓库拉压缩包了（现在只有本地压缩包这一条路）。

改完记得：

```powershell
cd D:\Ubuntu\DeepSeekHarness\packages\dsh-voice-standby
git add -A
git commit -m "feat: 启用远程模型源"
git push
```

---

## 私钥丢了怎么办

```powershell
ssh-keygen -t ed25519 -C "dsh-voice-standby" -f "$env:USERPROFILE\.ssh\id_ed25519_dsh_voice" -N ""
```

然后把新的 `.pub` 内容贴到 GitHub，旧的从 GitHub 删掉。
