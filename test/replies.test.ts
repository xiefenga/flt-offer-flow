import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import replies from "../desktop/replies.cjs";
import repository from "../desktop/history.cjs";

test("same recipient's offers stay separate and a manually linked reply anchors later mail", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const history = repository.historyStore(db);
    const mail = {
      email: "candidate@example.test",
      name: "候选人",
      subject: "Offer",
      templateHash: "v1",
      body: "正文",
      html: "<p>正文</p>",
    };
    for (const id of ["first", "second"]) {
      history.create(id, mail, "工程师", "offer.pdf", Buffer.from("pdf"), {});
    }
    const send = (id: string) => {
      const attempt = history.claim(id, "hr@example.test");
      history.finish(id, "已发送");
      return attempt.messageId;
    };
    const first = send("first");
    const second = send("second");
    assert.deepEqual(history.replyTargets([first]), ["first"]);
    assert.deepEqual(history.replyTargets([second]), ["second"]);
    const tencentId = second.replace("<", "<abcdef0123456789+");
    assert.deepEqual(history.replyTargets([tencentId]), ["second"]);
    assert.equal(history.replyTargets([first, tencentId]).length, 2);
    assert.deepEqual(
      history.replyTargets([second.replace("<", "<other+")]),
      [],
    );
    assert.equal(history.replyTargets([first, second]).length, 2);
    const original = Buffer.from(
      [
        "From: Candidate <candidate@example.test>",
        "Message-ID: <old-reply@example.test>",
        "Content-Type: text/html; charset=utf-8",
        "",
        "<p>收到，谢谢。</p>",
      ].join("\r\n"),
    );
    assert.equal(await replies.importReply(history, "second", original), 1);
    assert.equal(await replies.importReply(history, "second", original), 0);
    await assert.rejects(
      replies.importReply(history, "first", original),
      /另一份 Offer/,
    );
    assert.equal(history.detail("second").replies[0].body, "收到，谢谢。");
    assert.deepEqual(history.replyTargets(["<old-reply@example.test>"]), [
      "second",
    ]);
    assert.equal(history.detail("first").replies.length, 0);
    assert.equal(history.detail("second").status, "已发送");
  } finally {
    db.close();
  }
});
