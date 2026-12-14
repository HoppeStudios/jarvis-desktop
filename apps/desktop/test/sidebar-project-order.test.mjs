import assert from "node:assert/strict";
import test from "node:test";
import { compareProjectGroups } from "../src/lib/project-order.ts";

const at = (minutes) => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();

const group = (key, name, sessions, extra = {}) => ({
  key,
  name,
  sessions,
  ...extra,
});

const order = (groups, sort = "recent") =>
  [...groups].sort((a, b) => compareProjectGroups(a, b, sort)).map((g) => g.key);

test("background updates alone never reshuffle project groups", () => {
  const alpha = group("alpha", "Alpha", [
    { createdAt: at(1), updatedAt: at(1), conversationAt: at(1) },
  ]);
  const beta = group("beta", "Beta", [
    { createdAt: at(2), updatedAt: at(2), conversationAt: at(2) },
  ]);
  assert.deepEqual(order([alpha, beta]), ["beta", "alpha"]);
  // A tool write, streaming snapshot or metadata touch advances updatedAt only.
  alpha.sessions[0].updatedAt = at(99);
  assert.deepEqual(order([alpha, beta]), ["beta", "alpha"]);
});

test("a conversation boundary reorders groups by newest activity", () => {
  const alpha = group("alpha", "Alpha", [
    { createdAt: at(1), updatedAt: at(1), conversationAt: at(1) },
  ]);
  const beta = group("beta", "Beta", [
    { createdAt: at(2), updatedAt: at(2), conversationAt: at(2) },
  ]);
  alpha.sessions[0].conversationAt = at(10);
  assert.deepEqual(order([alpha, beta]), ["alpha", "beta"]);
  // Older conversationAt stays ignored; the boundary is what counts.
  beta.sessions[0].updatedAt = at(50);
  assert.deepEqual(order([alpha, beta]), ["alpha", "beta"]);
});

test("recency falls back to updatedAt when conversationAt is absent", () => {
  const legacy = group("legacy", "Legacy", [
    { createdAt: at(1), updatedAt: at(5) },
  ]);
  const fresh = group("fresh", "Fresh", [
    { createdAt: at(2), updatedAt: at(3), conversationAt: at(3) },
  ]);
  assert.deepEqual(order([legacy, fresh]), ["legacy", "fresh"]);
  fresh.sessions[0].conversationAt = at(7);
  assert.deepEqual(order([legacy, fresh]), ["fresh", "legacy"]);
});

test("newest conversation across all sessions decides the group", () => {
  const alpha = group("alpha", "Alpha", [
    { createdAt: at(1), updatedAt: at(1), conversationAt: at(4) },
    { createdAt: at(1), updatedAt: at(1), conversationAt: at(2) },
  ]);
  const beta = group("beta", "Beta", [
    { createdAt: at(2), updatedAt: at(2), conversationAt: at(3) },
  ]);
  assert.deepEqual(order([alpha, beta]), ["alpha", "beta"]);
});

test("pinned and archived buckets lead regardless of the sort mode", () => {
  const archived = group("archived", "Archived", [
    { createdAt: at(1), updatedAt: at(1), conversationAt: at(1) },
  ], { archived: true });
  const pinned = group("pinned", "Pinned", [
    { createdAt: at(2), updatedAt: at(2), conversationAt: at(2) },
  ], { pinned: true });
  const plain = group("plain", "Plain", [
    { createdAt: at(3), updatedAt: at(3), conversationAt: at(30) },
  ]);
  assert.deepEqual(order([plain, archived, pinned]), ["pinned", "plain", "archived"]);
  for (const sort of ["created", "oldest", "name", "recent"]) {
    const result = order([plain, archived, pinned], sort);
    assert.equal(result[0], "pinned", sort);
    assert.equal(result[2], "archived", sort);
  }
});

test("created and oldest sorts read immutable createdAt dates", () => {
  const alpha = group("alpha", "Alpha", [
    { createdAt: at(1), updatedAt: at(1), conversationAt: at(1) },
  ]);
  const beta = group("beta", "Beta", [
    { createdAt: at(2), updatedAt: at(2), conversationAt: at(2) },
  ]);
  assert.deepEqual(order([alpha, beta], "created"), ["beta", "alpha"]);
  assert.deepEqual(order([alpha, beta], "oldest"), ["alpha", "beta"]);
  // Background writes cannot move these buckets at all.
  alpha.sessions[0].updatedAt = at(99);
  alpha.sessions[0].conversationAt = at(99);
  assert.deepEqual(order([alpha, beta], "created"), ["beta", "alpha"]);
  assert.deepEqual(order([alpha, beta], "oldest"), ["alpha", "beta"]);
});

test("equal recency falls back to the stable key tie-break", () => {
  const zeta = group("zeta", "Zeta", [
    { createdAt: at(1), updatedAt: at(1), conversationAt: at(5) },
  ]);
  const alpha = group("alpha", "Alpha", [
    { createdAt: at(1), updatedAt: at(1), conversationAt: at(5) },
  ]);
  assert.deepEqual(order([zeta, alpha]), ["alpha", "zeta"]);
  assert.deepEqual(order([alpha, zeta]), ["alpha", "zeta"], "input order is irrelevant");
});