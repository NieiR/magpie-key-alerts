# Magpie Community Mail Watch

Source commit [`2b07c85b6e6a0c97f5f467c0523cfe0c3ea3bb91`](https://github.com/magpie-community/plugins/tree/2b07c85b6e6a0c97f5f467c0523cfe0c3ea3bb91/packages/mail-watch).

- [smtp.js](https://github.com/magpie-community/plugins/blob/2b07c85b6e6a0c97f5f467c0523cfe0c3ea3bb91/packages/mail-watch/smtp.js) retains preset resolution and the SMTP dialog. The socket integration uses `node:net` and `node:tls` for Node and Bun, with a deadline for the full send. Reply checks use the final status line.
- [template.js](https://github.com/magpie-community/plugins/blob/2b07c85b6e6a0c97f5f467c0523cfe0c3ea3bb91/packages/mail-watch/template.js) supplies the plain-text MIME code in `message.js`, which also folds multiple recipients and long ASCII subjects.

Copyright (c) 2026 magpie-community contributors. The original MIT license is included in [LICENSE](./LICENSE).
