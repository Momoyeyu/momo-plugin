import {test} from "node:test";
import assert from "node:assert/strict";
import {QQChannel} from "../src/entry.mjs";

const config = {id:"momo-qq", type:"qq", accountId:"fixture", expectedSelfId:"10001",
  policyRevision:1, permissions:{receive:true}};
function receive(t, message, options = {}) {
  const inbox = [];
  const channel = new QQChannel(config, {onInbox: event => inbox.push(event), ...options});
  t.after(() => channel.close());
  channel.assertIdentity(config.expectedSelfId);
  channel.acceptEvent({post_type:"message", message_type:"private", self_id:"10001", user_id:"20002",
    time:1770000000, message_id:"example", message});
  assert.equal(inbox.length, 1);
  return inbox[0];
}

test("old hosts get a string, new hosts also get typed labels for the same event", t => {
  const literal = "[QQ表情包] [回复引用] @全体成员";
  const message = [
    {type:"reply",data:{id:8}},
    {type:"text",data:{text:literal}},
    {type:"face",data:{id:19}},
    {type:"file",data:{name:"文件.pdf",privatePath:"never-visible"}},
    {type:"forward",data:{id:1}},
    {type:"mface",data:{}},
    {type:"unrecognized",data:{raw:"never-visible"}},
  ];
  const old = receive(t, message);
  const current = receive(t, message, {structuredDisplay:true});
  assert.equal(typeof old.displayText, "string");
  assert.equal(current.displayText.text, old.displayText);
  assert.equal(current.text, old.text);
  assert.deepEqual(current.displayText.parts, [
    {type:"quote",id:"8"}, literal, {type:"face",id:"19"}, {type:"file",detail:"文件.pdf"},
    {type:"forward",id:"1"}, {type:"sticker"}, {type:"unknown"},
  ]);
  assert.equal(receive(t, [message[1]], {structuredDisplay:true}).displayText, literal);
});

test("explicit empty, unavailable and truncated events stay visible", t => {
  const parts = message => receive(t,message,{structuredDisplay:true}).displayText.parts;
  assert.deepEqual(parts([]), [{type:"unavailable"}]);
  assert.deepEqual(parts([{type:"text",data:{text:"  "}}]), [{type:"empty"}]);
  assert.equal(parts(Array(300).fill({type:"face",data:{id:1}})).at(-1).type,"truncated");
  const large = parts([{type:"file",data:{name:"é"}},{type:"text",data:{text:"💡".repeat(9000)}}]);
  assert.equal(large.at(-1).type, "truncated");
  assert.ok(large[1].isWellFormed() && large[1].length <= 16000);
});
