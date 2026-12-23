# Magpie Key Alerts

[简体中文](README.md) · [Open in Magpie](https://usemagpie.ai/p/github/NieiR/magpie-key-alerts)

See usage, remaining budget, and the next reset for each gateway key in [Magpie Web](https://usemagpie.ai). Set a warning threshold per key and receive email or Feishu group notifications when usage reaches that threshold or a limit is exhausted. The dashboard and notification text are in Chinese.

![Key details and warning threshold with simulated usage](docs/detail.png)

## Install

Run this command as the user running the Magpie gateway.

```sh
magpie plugin add github:NieiR/magpie-key-alerts
```

Refresh Magpie Web and open **额度提醒**. Use a version with plugin page service support, over HTTPS or loopback. The plugin starts a local service on `127.0.0.1:35053` through Magpie. Keep that port private. The service account needs write access to the installed plugin folder for the temporary page grant. Enable only one copy per gateway.

## Set up notifications

1. Set limits in Magpie's Gateway Keys page. The plugin reads those native windows and can track token counts, estimated cost and subscription stop thresholds. You can [inspect usage](docs/usage.png) without configuring a sender.
2. Open **通知设置**. For email, enable **邮件通知**, select a supported provider and enter the sender, SMTP app password and default recipients. A key can override the recipient list. Each recipient gets a separate message.
3. For [Feishu](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot), paste the custom bot's V2 webhook. If required, enable signature checking and enter the signing secret or add a custom keyword. You can save the bot while automatic Feishu alerts are off. The test button sends a real message to the saved group. Turn on **飞书群通知** to enable automatic delivery.
4. Select each key and enable **本密钥提醒**. Adjust the threshold (default 80%) and exhaustion notifications. Turn on **提醒总开关** and save. Keys already over the threshold can trigger alerts immediately.

The gateway checks rules in the background. Each recipient and the bot have separate delivery records per key, budget window and alert stage. A failed delivery can retry while the condition still holds. A reset starts a new window. Usage estimates and reset timestamps are subject to the precision of the Magpie CLI.

## Privacy and access

Only grant trusted administrators access to the [notification settings](docs/channels.png). Every selected key shares the same Feishu group. Notifications can contain key names, ID suffixes, model scopes, usage and reset times. Choose appropriate recipients. Never submit live credentials, page grants or production configuration in issues.

Saved SMTP credentials, webhook and signing secret stay in the encrypted vault under Magpie's `key-alerts/private/` directory. The decryption key is on the same host. Protect both the vault and its key. Leave secret fields blank to keep a saved value, and provide new credentials when changing the sender or signed webhook.

## Development and license

Run `npm test` or `bun test`. Tests use a loopback mail server and mocked Feishu responses. See the [integration test requirements](README.md#开发验证) for the optional Magpie host tests.

This independent plugin is distributed under the [MIT license](LICENSE). Its mail implementation adapts Magpie Community's Mail Watch. See [upstream and changes](vendor/UPSTREAM.md) and [upstream license](vendor/LICENSE).
