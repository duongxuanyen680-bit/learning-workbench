// 生成 core/src/domain/cells_cases.json。用法：node rust/cases/cells.mjs
import { loadSource } from "../../scripts/repo.mjs";
import { outcome, seeded, writeCases } from "./table-cases.mjs";

const { PROPERTY_TYPES } = await loadSource("packages/domain/src/properties.ts");
const { encodeCell, cellFromJson, parseCellRequest } = await loadSource("packages/domain/src/cells.ts");
const { random, pick } = seeded(23);

const options = [
  { id: "o1", name: "甲" },
  { id: "o2", name: "乙" },
  { id: "o3", name: "丙" },
];
const property = (type) => ({ id: `p_${type}`, name: type, type, options: ["select", "multi_select", "status"].includes(type) ? options : [] });

const urls = [
  "http://a.com", "https://a.com/x?y=1#z", "HTTP://A.COM", "ftp://a.com", "mailto:a@b.c", "javascript:alert(1)", "a.com", "//a.com", "/x",
  "http://", "http:", "http:a.com", "http:/a.com", "http:///a.com", "http:\\\\a.com", " http://a.com ", "http://a b.com", "http://a.com/a b",
  "http://user@a.com", "http://:pw@a.com", "http://user:@a.com", "http://:@a.com", "http://@a.com", "http://a.com:65535", "http://a.com:65536",
  "http://a.com:x", "http://[::1]/", "http://[::1", "http://999.999.999.999", "http://0x7f.1", "http://1.2.3.4.5", "http://09", "http://a..b",
  "http://%41.com", "http://%zz", "http://中文.com", "http://xn--a", "http://xn--", "http://a.com.", "http://.", "http://-a-.com", "http://a_b",
  "http://a^b", "http://a|b", "http://<a>", "http://a%20b", "https://ex ample", "http://ａ．ｃｏｍ", "http://\u00ad", "http://1..", "http://a.1", "",
  `http://a.com/${"x".repeat(1986)}`, `http://a.com/${"x".repeat(1988)}`, "http://a.com/\n",
];
urls.push(
  ...["XN--A", "a.xn--a.com", "xn--a-", "xn--zzzzzzzzzzz", "xn--a.1", "xn--中", "ａ.xn--a", "%78n--a", "xn--a.中", "xn--a b", "xn--a^", "xn--maana-pta.com", "\u05d0a", "a\u200db", "\u0300a", "ß.de", "faß.de", "a。b", "１２７.0.0.1"].map(
    (host) => `http://${host}/`,
  ),
);
const emails = ["a@b", "@b", "a@", "a@b@c", "a b@c", "a@b\u3000", "a\u0085@b", "中@文", "ab", "", `${"a".repeat(198)}@b`, `${"a".repeat(199)}@b`];
const phones = ["123", "+86 (10) 6-7", "", " ", "１２３", "12a", "1".repeat(40), "1".repeat(41), "1\t2"];
const texts = ["x", "", "\u0001", "a\u0000b\u009fc", "\n", "中".repeat(2000), "中".repeat(2001), "😀".repeat(2000), "\"\\/\u2028", `\u007f${"a".repeat(2000)}`];
const numbers = [0, -0, 1.5, 0.1, 1e15, -1e15, 1.0000001e15, 1e-7, 1e21, 123456789012.25, -3];
const dates = ["2026-02-28", "2026-02-29", "2024-02-29", "2026-13-01", "0099-01-01", "2026-1-1", "2026-01-01T00:00"];
const lists = [[], ["o1"], ["o2", "o1", "o2"], ["o9"], ["o1", 1], Array(100).fill("o1"), Array(101).fill("o1")];
const relationLists = [[], ["r1", "r2", "r1"], ["bad id"], [1], Array(100).fill("r1"), Array(101).fill("r1"), Array.from({ length: 100 }, (_, i) => `${i}`.padStart(80, "x"))];
const others = [null, true, false, 1, "x", {}, [], "o1", "r1", { fileId: "f1" }];
const pools = {
  text: texts, url: urls, email: emails, phone: phones, number: numbers, date: dates, checkbox: [true, false],
  select: ["o1", "o3", "o9", ""], status: ["o2", "O1"], multi_select: lists, relation: relationLists, file: ["f1", "bad id", ""],
};

const encode = [];
const addEncode = (type, value) => {
  const input = JSON.stringify(value);
  encode.push({ type, input, ...outcome(() => encodeCell(property(type), JSON.parse(input))) });
};
for (const type of PROPERTY_TYPES) {
  for (const value of [...(pools[type] ?? []), null, 1, "x"]) addEncode(type, value);
}
for (let index = 0; index < 150; index += 1) addEncode(pick(PROPERTY_TYPES), pick(others));
const alphabet = ["http", "s", ":", "/", "@", ".", "a", "1", "0", "x", "%", "[", "]", "#", "?", " ", "\\", "-", "_", "中"];
for (let index = 0; index < 200; index += 1) {
  addEncode("url", `${pick(["http://", "https://", "http:", ""])}${Array.from({ length: random(8) }, () => pick(alphabet)).join("")}`);
}

const stored = [
  '"x"', "1", "-0", "1e400", "true", "null", "[]", '["a","b"]', '["a",1]', "{}", '{"fileId":"f1","x":2}', '{"fileId":3}', "x", "", '"2026-01-01"', "1.50", " 7 ",
];
const decode = PROPERTY_TYPES.flatMap((type) => stored.map((text) => ({ type, text, ok: JSON.stringify(cellFromJson(type, text)) })));

const requests = [
  null, [], {}, { value: 1 }, { propertyId: "p" }, { propertyId: "bad id", value: 1 }, { propertyId: "p1", value: null },
  { value: { a: [1] }, propertyId: "p1", extra: 2 }, { propertyId: 1, value: "x" },
].map((value) => {
  const input = JSON.stringify(value);
  return { input, ...outcome(() => parseCellRequest(JSON.parse(input))) };
});

writeCases("cells", { encode, decode, requests });
