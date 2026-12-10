import { describe, expect, it } from "vitest";
import { evaluate, evaluateUrl } from "../src/expr";
import { query, queryAll } from "../src/query";

/** Shaped like LibreHardwareMonitor's data.json: every level is { Text, Value, Children }. */
const sensor = (id: number, Text: string, Value: string, SensorId: string, Type: string) =>
  ({ id, Text, Value, SensorId, Type, Children: [] });
const lhm = {
  id: 0, Text: "Sensor", Value: "Value",
  Children: [{
    id: 1, Text: "MY-PC", Value: "",
    Children: [
      {
        id: 36, Text: "AMD Ryzen 9 7950X3D", Value: "", HardwareId: "/amdcpu/0",
        Children: [
          { id: 61, Text: "Powers", Value: "", Children: [sensor(62, "Package", "22.9 W", "/amdcpu/0/power/0", "Power")] },
          {
            id: 123, Text: "Temperatures", Value: "",
            Children: [
              sensor(124, "Core (Tctl/Tdie)", "45.6 °C", "/amdcpu/0/temperature/2", "Temperature"),
              sensor(125, "Package", "38.1 °C", "/amdcpu/0/temperature/3", "Temperature"),
            ],
          },
          { id: 133, Text: "Load", Value: "", Children: [sensor(134, "CPU Total", "1.3 %", "/amdcpu/0/load/0", "Load")] },
        ],
      },
      {
        id: 247, Text: "NVIDIA GeForce RTX 3080 Ti", Value: "", HardwareId: "/gpu-nvidia/0",
        Children: [
          {
            id: 255, Text: "Temperatures", Value: "",
            Children: [
              sensor(256, "GPU Core", "52.0 °C", "/gpu-nvidia/0/temperature/0", "Temperature"),
              sensor(257, "GPU Hot Spot", "58.7 °C", "/gpu-nvidia/0/temperature/2", "Temperature"),
            ],
          },
          { id: 259, Text: "Load", Value: "", Children: [sensor(260, "GPU Core", "3.0 %", "/gpu-nvidia/0/load/0", "Load")] },
        ],
      },
    ],
  }],
};

describe("query: LibreHardwareMonitor-style data", () => {
  it("finds a sensor by its id anywhere in the tree", () => {
    expect(query(lhm, '..[?SensorId=="/amdcpu/0/temperature/2"].Value')).toBe("45.6 °C");
  });
  it("combines conditions", () => {
    expect(query(lhm, '..[?Text=="Package" && Type=="Temperature"].Value')).toBe("38.1 °C");
    expect(query(lhm, '..[?Text=="Package" && Type=="Power"].Value')).toBe("22.9 W");
  });
  it("narrows step by step, by name instead of position", () => {
    expect(query(lhm, '..[?Text*="NVIDIA"]..[?Text=="Load"].Children[?Text=="GPU Core"].Value')).toBe("3.0 %");
    expect(query(lhm, '..[?HardwareId^="/gpu"]..[?Text=="GPU Core"].Value')).toBe("52.0 °C");
  });
  it("survives reordering", () => {
    const flipped = structuredClone(lhm);
    flipped.Children[0].Children.reverse();
    const q = '..[?SensorId=="/gpu-nvidia/0/temperature/2"].Value';
    expect(query(flipped, q)).toBe(query(lhm, q));
    expect(query(flipped, q)).toBe("58.7 °C");
  });
  it("returns the first match in document order", () => {
    expect(query(lhm, '..[?Text=="GPU Core"].Value')).toBe("52.0 °C");
    expect(queryAll(lhm, '..[?Text=="GPU Core"].Value')).toEqual(["52.0 °C", "3.0 %"]);
  });
  it("works in the Expression field, templates and maths", () => {
    expect(evaluate('..[?SensorId=="/amdcpu/0/load/0"].Value', lhm)).toBe("1.3 %");
    expect(evaluate('CPU {..[?SensorId=="/amdcpu/0/temperature/2"].Value}', lhm)).toBe("CPU 45.6 °C");
    expect(evaluate('={..[?SensorId=="/amdcpu/0/temperature/2"].Value}[0:4] * 2', lhm)).toBe("91.2");
    expect(evaluate('{..[?SensorId=="/amdcpu/0/load/0"].Value}[:-2]', lhm)).toBe("1.3");
  });
  it("shows n/a when nothing matches", () => {
    expect(evaluate('..[?SensorId=="/nope"].Value', lhm)).toBe("n/a");
  });
});

const data = {
  items: [{ name: "a", n: 1, tags: ["x"] }, { name: "b", n: 5 }, { name: "c", n: "12", on: false }],
  obj: { p: { v: 1 }, q: { v: 2 } },
  "dotted.key": 3,
  nul: null,
  text: "a}b",
};

describe("query: syntax", () => {
  it("keeps the old path forms", () => {
    expect(query(data, "items[1].name")).toBe("b");
    expect(query(data, "items.1.name")).toBe("b");
    expect(query(data, ".items[0].name.")).toBe("a");
    expect(query(data, "")).toBe(data);
    expect(query(data, "items.length")).toBe(3);
  });
  it("accepts a leading $", () => {
    expect(query(data, "$.items[0].name")).toBe("a");
    expect(query(data, "$")).toBe(data);
    expect(query({ $x: 1 }, "$x")).toBe(1);
  });
  it("indexes from the end", () => {
    expect(query(data, "items[-1].name")).toBe("c");
    expect(query(data, "items[-9]")).toBeUndefined();
  });
  it("supports wildcards and quoted names", () => {
    expect(queryAll(data, "items[*].name")).toEqual(["a", "b", "c"]);
    expect(queryAll(data, "obj.*.v")).toEqual([1, 2]);
    expect(query(data, "['dotted.key']")).toBe(3);
    expect(query(data, 'obj["q"].v')).toBe(2);
  });
  it("searches recursively", () => {
    expect(queryAll(data, "..v")).toEqual([1, 2]);
    expect(queryAll(data, "obj..v")).toEqual([1, 2]);
    expect(query(data, "..tags[0]")).toBe("x");
  });
  it("compares numbers, numeric text and text", () => {
    expect(queryAll(data, "items[?n > 2].name")).toEqual(["b", "c"]);
    expect(queryAll(data, "items[?n == 12].name")).toEqual(["c"]);
    expect(queryAll(data, 'items[?name != "a"].name')).toEqual(["b", "c"]);
    expect(queryAll(data, 'items[?name >= "b"].name')).toEqual(["b", "c"]);
    expect(queryAll(data, "items[?@.n <= 1].name")).toEqual(["a"]);
    expect(queryAll(data, 'items[?name $= "c" || name ^= "a"].name')).toEqual(["a", "c"]);
  });
  it("tests existence, booleans and null", () => {
    expect(queryAll(data, "items[?tags].name")).toEqual(["a"]);
    expect(queryAll(data, "items[?!tags].name")).toEqual(["b", "c"]);
    expect(queryAll(data, "items[?on == false].name")).toEqual(["c"]);
    expect(query({ a: [{ x: null }, { x: 1 }] }, "a[?x == null].x")).toBeNull();
  });
  it("groups with parentheses and reads nested paths", () => {
    expect(queryAll(data, 'items[?(name == "a" || name == "b") && n > 1].name')).toEqual(["b"]);
    expect(queryAll(data, 'items[?tags[0] == "x"].name')).toEqual(["a"]);
  });
  it("filters object values too", () => {
    expect(query(data, "obj[?v == 2].v")).toBe(2);
  });
  it("keeps quoted } and ] inside templates", () => {
    const d = { a: [{ k: "x]}", v: 7 }] };
    expect(evaluate('{a[?k == "x]}"].v}', d)).toBe("7");
    expect(evaluate('={a[?k == "x]}"].v} + 1', d)).toBe("8");
    expect(evaluateUrl('https://e.com/?v={a[?k == "x]}"].v}', d)).toBe("https://e.com/?v=7");
  });
  it("can't reach the prototype", () => {
    expect(query(data, "constructor")).toBeUndefined();
    expect(query(data, "['__proto__']")).toBeUndefined();
    expect(queryAll(data, "items[?constructor].name")).toEqual([]);
  });
  it.each([
    ["items[", 'Expected an index'],
    ["items[?n ==]", "Expected a name"],
    ["items[?n == 1", 'Expected "]"'],
    ["items[abc]", "Expected an index"],
    ["a...b", 'Unexpected "."'],
    ["a..", "Expected a name after .."],
    ["items[?'x]", "Unterminated string"],
    ["items[?(n == 1]", 'Expected ")"'],
  ])("rejects %s", (q, msg) => {
    expect(() => query(data, q)).toThrow(msg);
  });
});

describe("multi-line expressions", () => {
  it("keeps line breaks in templates and allows them inside expressions", () => {
    expect(evaluate('{..[?SensorId=="/amdcpu/0/load/0"].Value}\n{..[?SensorId=="/amdcpu/0/temperature/2"].Value}', lhm))
      .toBe("1.3 %\n45.6 °C");
    expect(evaluate("=fixed(\n  {items[0].n} +\n  {items[1].n},\n  1\n)", data)).toBe("6.0");
    expect(query(data, 'items[?name == "b"\n  && n > 1].name')).toBe("b");
  });
});
