const { ImapFlow } = require("imapflow");
const PostalMime = require("postal-mime");
const { convert } = require("html-to-text");
const { text } = require("node:stream/consumers");
const { createHash } = require("node:crypto");

const headerNames = [
  "Message-ID",
  "From",
  "Date",
  "In-Reply-To",
  "References",
  "Auto-Submitted",
  "Content-Type",
  "Return-Path",
  "X-Autoreply",
  "X-Autorespond",
];
function references(mail) {
  return [mail.inReplyTo, mail.references].join(" ").match(/<[^<>\s]+>/g) ?? [];
}
function automated(mail) {
  return mail.headers.some(
    ({ key, value }) =>
      (key === "auto-submitted" && !/^no(?:\s|;|$)/i.test(value)) ||
      (key === "return-path" && value.trim() === "<>") ||
      (key === "content-type" && /^multipart\/report\b/i.test(value)) ||
      ["x-autoreply", "x-autorespond"].includes(key),
  );
}
function bodyPart(node, type) {
  if (
    !node ||
    node.disposition === "attachment" ||
    node.type === "message/rfc822"
  ) {
    return null;
  }
  if (node.type === type) {
    return node;
  }
  for (const child of node.childNodes ?? []) {
    const found = bodyPart(child, type);
    if (found) {
      return found;
    }
  }
  return null;
}
async function replyBody(client, uid) {
  const message = await client.fetchOne(
    uid,
    { bodyStructure: true },
    { uid: true },
  );
  if (!message) {
    return null; // Expunged between the header and body fetch.
  }
  const part =
    bodyPart(message.bodyStructure, "text/plain") ??
    bodyPart(message.bodyStructure, "text/html");
  if (!part) {
    return "（无文本正文）";
  }
  const limit = 256 * 1024;
  const { content } = await client.download(uid, part.part || "1", {
    uid: true,
    maxBytes: limit + 1,
  });
  if (!content) {
    return null;
  }
  const raw = await text(content);
  const body = part.type === "text/html" ? convert(raw) : raw;
  return Buffer.byteLength(raw) > limit
    ? body + "\n（正文较长，仅显示前 256 KB）"
    : body;
}
function saveMail(history, offerId, mail, fallbackId, received, body) {
  return history.addReply(
    offerId,
    mail.messageId || fallbackId,
    mail.from?.address || "未知发件人",
    received,
    body,
    automated(mail),
  );
}
async function importReply(history, offerId, raw) {
  const mail = await PostalMime.parse(raw, { forceRfc822Attachments: true });
  if (!mail.from?.address) {
    throw Error("邮件缺少发件人");
  }
  const targets = history.replyTargets(
    [...references(mail), mail.messageId].filter(Boolean),
  );
  if (targets.some((id) => id !== offerId)) {
    throw Error("这封邮件引用了另一份 Offer");
  }
  const date = new Date(mail.date);
  return saveMail(
    history,
    offerId,
    mail,
    "eml:" + createHash("sha256").update(raw).digest("hex"),
    Number.isFinite(date.getTime())
      ? date.toISOString()
      : new Date().toISOString(),
    mail.text || convert(mail.html || "") || "（无文本正文）",
  );
}

async function syncInbox(config, password, history, get, put) {
  const client = new ImapFlow({
    host: config.imapHost,
    port: config.imapPort,
    secure: true,
    auth: { user: config.user, pass: password },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 45000,
  });
  // A connection error also rejects the active command.
  client.on("error", () => client.close());
  try {
    await client.connect();
    const mailbox = await client.mailboxOpen("INBOX", { readOnly: true });
    const key =
      "imap-cursor:" +
      JSON.stringify([config.imapHost, config.imapPort, config.user]);
    const validity = String(mailbox.uidValidity);
    const cursor = get(key, {});
    // Revisit messages that the older matcher skipped before advancing its cursor.
    const checkpoint = { validity, matchVersion: 2 };
    const after =
      cursor.validity === validity &&
      cursor.matchVersion === checkpoint.matchVersion
        ? cursor.uid
        : 0;
    const last = mailbox.uidNext ? mailbox.uidNext - 1 : null;
    if (!mailbox.exists || (last !== null && after >= last)) {
      return 0;
    }
    const uids = await client.search(
      {
        uid: after + 1 + ":" + (last ?? "*"),
        or: [
          { header: { "in-reply-to": true } },
          { header: { references: true } },
        ],
      },
      { uid: true, strict: true },
    );
    if (!Array.isArray(uids)) {
      throw Error("收件箱查询失败");
    }
    const pending = uids.filter((uid) => uid > after).sort((a, b) => a - b);
    let added = 0;
    for (let i = 0; i < pending.length; i += 100) {
      const batch = pending.slice(i, i + 100);
      const messages = await client.fetchAll(
        batch,
        { headers: headerNames, internalDate: true },
        { uid: true },
      );
      for (const message of messages.sort((a, b) => a.uid - b.uid)) {
        const mail = await PostalMime.parse(message.headers);
        const targets = history.replyTargets(references(mail));
        if (targets.length !== 1) {
          continue;
        }
        const body = await replyBody(client, message.uid);
        if (body !== null) {
          added += saveMail(
            history,
            targets[0],
            mail,
            JSON.stringify([key, validity, message.uid]),
            new Date(message.internalDate).toISOString(),
            body,
          );
        }
      }
      put(key, { ...checkpoint, uid: batch.at(-1) });
    }
    if (last !== null) {
      put(key, { ...checkpoint, uid: last });
    }
    return added;
  } catch (error) {
    throw Error(
      error.authenticationFailed
        ? "IMAP 登录失败，请检查账号、授权码和收件权限。"
        : "同步回复失败，请检查 IMAP 服务器、TLS 端口和网络后重试。",
      { cause: error },
    );
  } finally {
    await client.logout().catch(() => client.close());
  }
}
module.exports = { syncInbox, importReply };
