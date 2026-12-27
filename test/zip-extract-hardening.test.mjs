// 离线单测：lib/zip-extract.js（zip 解包硬化）。
// 手写最小合法 stored/deflated zip 缓冲（本地头 + 中央目录 + EOCD），全部在 mkdtemp 临时目录里解包；不联网、不读真实用户目录。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  DEFAULT_ZIP_MAX_BYTES,
  DEFAULT_ZIP_MAX_ENTRIES,
  safeZipName,
  listZipEntries,
  listZipFile,
  extractZipBuffer,
  extractZipArchive,
  unzipTools,
} from "../lib/zip-extract.js";

/** 每个测试独立临时目录；结束时递归清理。 */
function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-zip-"));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const result = fn(dir);
    if (result && typeof result.then === "function") return result.finally(cleanup);
    cleanup();
    return result;
  } catch (error) {
    cleanup();
    throw error;
  }
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

/**
 * 手工构造 zip 缓冲。
 * @param {Array<{name:string, data?:Buffer|string, method?:number, compData?:Buffer, crc?:number, compSize?:number, uncompSize?:number, flags?:number}>} entries
 *   method 0 = stored，8 = deflated（默认按 method 自动压缩）；可显式给 compData / 尺寸 / crc 覆盖字段以伪造中央目录记录。
 * @param {object} [overrides] 可覆盖 EOCD 的条目计数（eocdEntries）或中央目录偏移（centralOffset）。
 */
function buildZip(entries, overrides = {}) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.method ?? 0;
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? "", "utf8");
    const body = entry.compData ? Buffer.from(entry.compData) : method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = (entry.crc ?? zlib.crc32(data)) >>> 0;
    // 本地文件头：30 字节 + 名称。
    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(entry.flags ?? 0x0800, 6); // UTF-8 名称
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0x21, 12); // mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.compSize ?? body.length, 18);
    local.writeUInt32LE(entry.uncompSize ?? data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra len
    localChunks.push(local, nameBuf, body);
    // 中央目录项：46 字节 + 名称。
    const central = Buffer.alloc(46);
    central.writeUInt32LE(SIG_CENTRAL, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(entry.flags ?? 0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.compSize ?? body.length, 20);
    central.writeUInt32LE(entry.uncompSize ?? data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra len
    central.writeUInt16LE(0, 32); // comment len
    central.writeUInt16LE(0, 34); // disk number start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42); // local header offset
    centralChunks.push(Buffer.concat([central, nameBuf]));
    offset += local.length + nameBuf.length + body.length;
  }
  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir disk
  eocd.writeUInt16LE(overrides.eocdEntries ?? entries.length, 8);
  eocd.writeUInt16LE(overrides.eocdEntries ?? entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(overrides.centralOffset ?? offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localChunks, centralDir, eocd]);
}

const hasCode = (code) => (error) => error && (error.code === code || (typeof error.message === "string" && error.message.includes(code)));

test("常量与工具顺序：导出合理的默认值与平台解压器列表", () => {
  assert.equal(typeof DEFAULT_ZIP_MAX_ENTRIES, "number");
  assert.equal(typeof DEFAULT_ZIP_MAX_BYTES, "number");
  assert.ok(DEFAULT_ZIP_MAX_ENTRIES >= 1000 && DEFAULT_ZIP_MAX_ENTRIES <= 100000);
  assert.equal(DEFAULT_ZIP_MAX_BYTES, 512 * 1024 * 1024);
  assert.equal(typeof extractZipArchive, "function");
  assert.ok(Array.isArray(unzipTools("win32")) && unzipTools("win32").includes("node"));
  assert.ok(Array.isArray(unzipTools("linux")) && unzipTools("linux").includes("node"));
  assert.equal(unzipTools("win32")[0], "node");
  assert.equal(unzipTools(undefined).length >= 1, true);
});

test("函数形状：safeZipName / listZipEntries / extractZipBuffer 均为导出函数", () => {
  assert.equal(typeof safeZipName, "function");
  assert.equal(typeof listZipEntries, "function");
  assert.equal(typeof listZipFile, "function");
  assert.equal(typeof extractZipBuffer, "function");
});

test("safeZipName：拒绝路径穿越、绝对路径、盘符、NTFS 数据流、控制字符、尾部点/空格与 Windows 设备名", () => {
  const rejects = [
    "../x",
    "a/../../x",
    "a/../b",
    "..",
    "./x",
    "a/./b",
    "/leading",
    "//server/share/x",
    "\\\\server\\share\\x",
    "C:/x",
    "c:\\x",
    "D:evil.txt",
    "a/b:c",
    "a/stream.txt:$DATA",
    "CON",
    "con",
    "aux.txt",
    "Aux.log.txt",
    "NUL",
    "nul.txt",
    "PRN",
    "COM1",
    "com9.log",
    "dir/COM1",
    "LPT1",
    "dir/LPT9.txt",
    "CON .txt",
    "x.",
    "a/b.",
    "a/b ",
    "a//b",
    "a/b\0c",
    "a\u0001b",
    "a\u001fb",
    "a\u007fb",
    "x\\..\\y",
    "a\\b\\..\\..\\evil.txt",
  ];
  for (const name of rejects) {
    assert.throws(() => safeZipName(name), hasCode("Invalid zip path"), `应拒绝：${JSON.stringify(name)}`);
  }
});

test("safeZipName：接受普通相对路径并归一化反斜杠；目录条目/空值返回空字符串", () => {
  assert.equal(safeZipName("a/b/c.txt"), "a/b/c.txt");
  assert.equal(safeZipName("pkg-master/lib/index.js"), "pkg-master/lib/index.js");
  assert.equal(safeZipName("dsh-purge-0123abc/package.json"), "dsh-purge-0123abc/package.json");
  assert.equal(safeZipName("a\\b\\c.txt"), "a/b/c.txt", "反斜杠统一转成正斜杠");
  assert.equal(safeZipName("a/b/c.txt/"), "", "目录条目通过校验后返回空串（由调用方跳过）");
  assert.equal(safeZipName("pkg-master/"), "");
  assert.equal(safeZipName("pkg-master/sub/"), "");
  // 合法文件名里包含设备名前缀但不是保留设备名。
  assert.equal(safeZipName("pkg-master/console.js"), "pkg-master/console.js");
  assert.equal(safeZipName("pkg-master/nulify.txt"), "pkg-master/nulify.txt");
  assert.equal(safeZipName("pkg-master/aux-data/file.txt"), "pkg-master/aux-data/file.txt");
  assert.equal(safeZipName("pkg-master/file with space.txt"), "pkg-master/file with space.txt");
  assert.equal(safeZipName("pkg-master/中文/说明.md"), "pkg-master/中文/说明.md");
  // 空名称 / 假值。
  assert.equal(safeZipName(""), "");
  assert.equal(safeZipName(null), "");
  assert.equal(safeZipName(undefined), "");
  // 纯斜杠（"///" 归一化后以 '/' 开头）按绝对路径/无主目录拒绝；普通目录条目返回空串。
  assert.throws(() => safeZipName("///"), hasCode("Invalid zip path"));
  assert.throws(() => safeZipName("\\\\"), hasCode("Invalid zip path"));
  withTempDir((tmp) => {
    const dest = path.join(tmp, "dirs");
    extractZipBuffer(buildZip([{ name: "pkg-master/", data: "" }, { name: "pkg-master/sub/", data: "" }, { name: "pkg-master/ok.txt", data: "OK" }]), dest);
    assert.equal(fs.readFileSync(path.join(dest, "pkg-master/ok.txt"), "utf8"), "OK");
    assert.deepEqual(fs.readdirSync(path.join(dest, "pkg-master")), ["ok.txt"], "目录条目被跳过，只写出文件条目");
  });
});

test("listZipEntries：读出全部条目名（含目录条目），反斜杠统一为斜杠", () => {
  const zip = buildZip([
    { name: "pkg-master/", data: "" },
    { name: "pkg-master/lib/", data: "" },
    { name: "pkg-master/lib/a.txt", data: "hello world", method: 0 },
    { name: "pkg-master/package.json", data: '{"name":"dsh-purge"}', method: 0 },
    { name: "pkg-master/win\\style.txt", data: "x" },
    { name: "pkg-master/压缩.txt", data: "deflate", method: 8 },
  ]);
  const names = listZipEntries(zip);
  assert.deepEqual(names, [
    "pkg-master/",
    "pkg-master/lib/",
    "pkg-master/lib/a.txt",
    "pkg-master/package.json",
    "pkg-master/win/style.txt",
    "pkg-master/压缩.txt",
  ]);
});

test("extractZipBuffer：stored 条目解出原始字节并写入正确的相对路径（含空文件、二进制与 UTF-8）", () => {
  withTempDir((tmp) => {
    const binary = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x80, 0x7f]);
    const utf8 = "你好，世界\n第二行\n";
    const z = buildZip([
      { name: "pkg-master/", data: "" },
      { name: "pkg-master/lib/", data: "" },
      { name: "pkg-master/lib/index.js", data: "export const ok = true;\n" },
      { name: "pkg-master/data.bin", data: binary },
      { name: "pkg-master/empty.txt", data: "" },
      { name: "pkg-master/中文/说明.txt", data: utf8 },
    ]);
    const dest = path.join(tmp, "out");
    extractZipBuffer(z, dest);
    assert.equal(fs.readFileSync(path.join(dest, "pkg-master/lib/index.js"), "utf8"), "export const ok = true;\n");
    assert.deepEqual(fs.readFileSync(path.join(dest, "pkg-master/data.bin")), binary);
    assert.equal(fs.readFileSync(path.join(dest, "pkg-master/empty.txt"), "utf8"), "");
    assert.equal(fs.readFileSync(path.join(dest, "pkg-master/中文/说明.txt"), "utf8"), utf8);
    assert.equal(fs.statSync(path.join(dest, "pkg-master/lib")).isDirectory(), true);
    // dest 不存在时自动创建。
    const dest2 = path.join(tmp, "deep", "nested", "dest");
    extractZipBuffer(buildZip([{ name: "a.txt", data: "A" }]), dest2);
    assert.equal(fs.readFileSync(path.join(dest2, "a.txt"), "utf8"), "A");
    // 重复解包（覆盖）幂等。
    extractZipBuffer(z, dest);
    assert.equal(fs.readFileSync(path.join(dest, "pkg-master/lib/index.js"), "utf8"), "export const ok = true;\n");
  });
});

test("extractZipBuffer：deflated（method 8）条目也能正确解压并校验长度", () => {
  withTempDir((tmp) => {
    const text = "重复内容 ".repeat(200);
    const z = buildZip([{ name: "pkg-master/notes.txt", data: text, method: 8 }]);
    assert.ok(z.length < text.length, "deflated 后体积应更小");
    const dest = path.join(tmp, "out");
    extractZipBuffer(z, dest);
    assert.equal(fs.readFileSync(path.join(dest, "pkg-master/notes.txt"), "utf8"), text);
  });
});

test("extractZipBuffer：畸形的 zip 缓冲（空/非 Buffer/截断/签名损坏/伪造大小）抛错", () => {
  withTempDir((tmp) => {
    const dest = path.join(tmp, "out");
    for (const bad of [null, undefined, "not a zip", 42, Buffer.alloc(0), Buffer.alloc(10), Buffer.from("PK\u0005\u0006".repeat(3), "utf8")]) {
      assert.throws(() => listZipEntries(bad), hasCode("Not a zip file"), "畸形输入应报 Not a zip file");
      assert.throws(() => extractZipBuffer(bad, dest), hasCode("Not a zip file"));
    }
    assert.equal(fs.existsSync(dest), false, "解析失败时不应创建目标目录");
    const valid = buildZip([{ name: "pkg-master/a.txt", data: "hello" }]);
    // 截断到 EOCD 之前：找不到 EOCD。
    assert.throws(() => listZipEntries(valid.subarray(0, valid.length - 30)), hasCode("Not a zip file"));
    // 破坏中央目录签名。
    const eocdOffset = valid.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const cdOffset = valid.readUInt32LE(eocdOffset + 16);
    const badCentral = Buffer.from(valid);
    badCentral.writeUInt32LE(0xdeadbeef, cdOffset);
    assert.throws(() => listZipEntries(badCentral), hasCode("Corrupt zip central directory"));
    assert.throws(() => extractZipBuffer(badCentral, dest), hasCode("Corrupt zip central directory"));
    // EOCD 声称有 3 个条目但中央目录只有 1 个：读取第二个时越界或签名不符。
    const lyingCount = buildZip([{ name: "pkg-master/a.txt", data: "hello" }], { eocdEntries: 3 });
    assert.throws(() => listZipEntries(lyingCount), hasCode("Corrupt zip central directory"));
    // 破坏本地文件头签名：此时已通过中央目录预检，extractZipBuffer 已建立 dest，随后报 Corrupt zip local header。
    const badLocal = Buffer.from(valid);
    badLocal.writeUInt32LE(0xdeadbeef, 0);
    assert.throws(() => extractZipBuffer(badLocal, dest), hasCode("Corrupt zip local header"));
    assert.deepEqual(fs.readdirSync(dest), [], "本地头损坏时不得写出任何文件");
  });
});

test("extractZipBuffer：伪造的中央目录大小与实际解压大小不一致时抛错", () => {
  withTempDir((tmp) => {
    // 声明 uncompSize 比实际 stored 数据小。
    const smaller = buildZip([{ name: "a.txt", data: "hello world", uncompSize: 5 }]);
    assert.throws(() => extractZipBuffer(smaller, path.join(tmp, "o1")), hasCode("zip entry size does not match central directory"));
    // 声明的 compSize 超过实际缓冲范围。
    const hugeComp = buildZip([{ name: "a.txt", data: "hello", compSize: 9999 }]);
    assert.throws(() => extractZipBuffer(hugeComp, path.join(tmp, "o2")), hasCode("Truncated zip data"));
    // 声明更大 uncompSize（limit 足够大，预检通过，但实际长度对不上）。
    const bigger = buildZip([{ name: "a.txt", data: "hello", uncompSize: 100 }]);
    assert.throws(() => extractZipBuffer(bigger, path.join(tmp, "o3")), hasCode("zip entry size does not match central directory"));
    // 不支持的压缩方式。
    const storeOnly = buildZip([{ name: "a.txt", data: "hello", method: 0 }]);
    const eocd = storeOnly.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const cd = storeOnly.readUInt32LE(eocd + 16);
    const badMethod = Buffer.from(storeOnly);
    badMethod.writeUInt16LE(99, cd + 10);
    assert.throws(() => extractZipBuffer(badMethod, path.join(tmp, "o4")), hasCode("Unsupported zip compression method 99"));
    // zip64 哨兵值。
    const z64 = buildZip([{ name: "a.txt", data: "hello", method: 0 }]);
    const cd64 = z64.readUInt32LE(z64.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) + 16);
    z64.writeUInt32LE(0xffffffff, cd64 + 24);
    assert.throws(() => extractZipBuffer(z64, path.join(tmp, "o5")), hasCode("zip64 is not supported"));
  });
});

test("extractZipBuffer：路径穿越/绝对路径/盘符/ADS/设备名条目在写盘前被拒绝，不逃逸出 dest", () => {
  withTempDir((tmp) => {
    const evilNames = ["../evil.txt", "a/../../evil.txt", "..\\..\\evil.txt", "/abs-evil.txt", "C:/evil.txt", "a/b:c", "CON", "aux.txt", "x.", "a/b\0c"];
    for (const name of evilNames) {
      const z = buildZip([{ name, data: "EVIL" }]);
      // 列表本身只读中央目录，不会抛。
      assert.deepEqual(listZipEntries(z), [name.replace(/\\/g, "/")]);
      const dest = path.join(tmp, "dest");
      assert.throws(() => extractZipBuffer(z, dest), hasCode("Invalid zip path"), `应拒绝条目 ${JSON.stringify(name)}`);
      assert.equal(fs.existsSync(dest), false, `拒绝 ${JSON.stringify(name)} 时不应创建 dest`);
      assert.equal(fs.existsSync(path.join(tmp, "evil.txt")), false, "不得在 dest 父目录写出 evil.txt");
      assert.equal(fs.existsSync(path.join(path.dirname(tmp), "evil.txt")), false, "不得在临时根之外写出 evil.txt");
    }
    // 危险条目夹在合法条目后面：预检先于写盘，合法文件也不应被写出。
    const mixed = buildZip([
      { name: "pkg-master/ok.txt", data: "OK" },
      { name: "pkg-master/../../escape.txt", data: "EVIL" },
    ]);
    const dest = path.join(tmp, "mixed");
    assert.throws(() => extractZipBuffer(mixed, dest), hasCode("Invalid zip path"));
    assert.equal(fs.existsSync(dest), false, "预检失败时不能留下半成品");
    // 同名普通目录条目混合则正常解出。
    const safe = buildZip([
      { name: "pkg-master/", data: "" },
      { name: "pkg-master/ok.txt", data: "OK" },
    ]);
    const destSafe = path.join(tmp, "safe");
    extractZipBuffer(safe, destSafe);
    assert.equal(fs.readFileSync(path.join(destSafe, "pkg-master/ok.txt"), "utf8"), "OK");
  });
});

test("extractZipBuffer：maxEntries 与 maxBytes 上限生效（含 0 与伪造声明大小）", () => {
  withTempDir((tmp) => {
    const z = buildZip([
      { name: "a.txt", data: "12345" },
      { name: "b.txt", data: "67890" },
      { name: "c.txt", data: "abcde" },
    ]);
    assert.throws(() => extractZipBuffer(z, path.join(tmp, "e1"), { maxEntries: 2 }), hasCode("zip has too many entries (3 > 2)"));
    assert.equal(fs.existsSync(path.join(tmp, "e1")), false);
    assert.throws(() => extractZipBuffer(z, path.join(tmp, "e2"), { maxEntries: 0 }), hasCode("zip has too many entries"));
    // 声明总大小 15 字节；maxBytes 14 拒绝，15 与更大接受。
    assert.throws(() => extractZipBuffer(z, path.join(tmp, "b1"), { maxBytes: 14 }), hasCode("zip uncompressed size exceeds limit of 14 bytes"));
    assert.equal(fs.existsSync(path.join(tmp, "b1")), false);
    assert.throws(() => extractZipBuffer(z, path.join(tmp, "b2"), { maxBytes: 0 }), hasCode("zip uncompressed size exceeds limit"));
    extractZipBuffer(z, path.join(tmp, "b3"), { maxBytes: 15 });
    assert.equal(fs.readFileSync(path.join(tmp, "b3/c.txt"), "utf8"), "abcde");
    // 非法 limits 回落默认值（不会变成 0 或负数）。
    extractZipBuffer(z, path.join(tmp, "b4"), { maxBytes: -1, maxEntries: "many" });
    assert.equal(fs.readFileSync(path.join(tmp, "b4/a.txt"), "utf8"), "12345");
    // 高压缩比条目：声明大小被伪造成很小，实际解压超出 maxBytes → zlib 限长兜底。
    const bomb = buildZip([{ name: "bomb.txt", data: "A".repeat(100000), method: 8, uncompSize: 10 }]);
    assert.throws(() => extractZipBuffer(bomb, path.join(tmp, "bomb"), { maxBytes: 4096 }), hasCode("zip uncompressed size exceeds limit of 4096 bytes"));
    // 无压缩的伪造声明：stored 数据本身大于剩余预算。
    const fakeStored = buildZip([{ name: "fake.txt", data: "A".repeat(5000), method: 0, uncompSize: 10 }]);
    assert.throws(() => extractZipBuffer(fakeStored, path.join(tmp, "fake"), { maxBytes: 100 }), hasCode("zip uncompressed size exceeds limit of 100 bytes"));
    // 正常 deflate 压缩率在预算内可解。
    const normal = buildZip([{ name: "notes.txt", data: "hello ".repeat(50), method: 8 }]);
    extractZipBuffer(normal, path.join(tmp, "n1"), { maxBytes: 1000 });
    assert.equal(fs.readFileSync(path.join(tmp, "n1/notes.txt"), "utf8"), "hello ".repeat(50));
  });
});

test("listZipFile：从磁盘读取 zip 并列出条目（临时文件）", () => {
  withTempDir((tmp) => {
    const zipPath = path.join(tmp, "sample.zip");
    fs.writeFileSync(zipPath, buildZip([{ name: "pkg-master/", data: "" }, { name: "pkg-master/a.txt", data: "A" }]));
    assert.deepEqual(listZipFile(zipPath), ["pkg-master/", "pkg-master/a.txt"]);
  });
});

test("extractZipArchive：恶意归档在调用外部工具前就被预检拒绝；纯 node 路径可解出合法归档", () => {
  withTempDir((tmp) => {
    const zipPath = path.join(tmp, "bad.zip");
    fs.writeFileSync(zipPath, buildZip([{ name: "../evil.txt", data: "EVIL" }]));
    const dest = path.join(tmp, "out");
    assert.throws(() => extractZipArchive(zipPath, dest, ["node"], {}), hasCode("Invalid zip path"));
    assert.equal(fs.existsSync(path.join(tmp, "evil.txt")), false);
    // 只用 node 解压器（不调用外部命令）。
    const goodPath = path.join(tmp, "good.zip");
    fs.writeFileSync(goodPath, buildZip([{ name: "pkg-master/a.txt", data: "ok" }, { name: "pkg-master/b.txt", data: "two", method: 8 }]));
    const dest2 = path.join(tmp, "out2");
    assert.equal(extractZipArchive(goodPath, dest2, ["node"], {}), "node");
    assert.equal(fs.readFileSync(path.join(dest2, "pkg-master/a.txt"), "utf8"), "ok");
    assert.equal(fs.readFileSync(path.join(dest2, "pkg-master/b.txt"), "utf8"), "two");
  });
});
