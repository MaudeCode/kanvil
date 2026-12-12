import { expect, it } from "vite-plus/test";
import { searchOperations } from "./mcp-search.ts";

it("ranks partial matches by name and description, breaking ties by name", () => {
  const catalog = [
    { name: "read_item", description: "Show an epic" },
    { name: "list_labels", description: "Read labels" },
    { name: "archive_item", description: "Update a ticket" },
    { name: "get_epic", description: "Read details" },
    { name: "add_tag", description: "Add a label to an epic" },
    { name: "tag_epic", description: "Apply a label" },
  ];
  const result = searchOperations(catalog, "  EPIC   label ");
  expect(result.operations.map((row) => row.name)).toEqual([
    "tag_epic",
    "add_tag",
    "get_epic",
    "list_labels",
    "read_item",
  ]);
});

it("bounds a blank search and lists operations alphabetically", () => {
  const catalog = Array.from("ponmlkjihgfedcba", (name) => ({ name, description: "Read" }));
  const result = searchOperations(catalog, "  ");
  expect(result.operations.map((row) => row.name)).toEqual(Array.from("abcdefghijklmno"));
  expect(result.total).toBe(16);
});

it("counts all matches before returning the best 15", () => {
  const catalog = Array.from("abcdefghijklmnop", (name) => ({ name, description: "Read an epic" }));
  const best = { name: "get_epic", description: "Read details" };
  expect(searchOperations([...catalog, best], "epic")).toEqual({
    operations: [best, ...catalog.slice(0, 14)],
    total: 17,
  });
});

it("returns an empty list and zero total when no operation matches", () => {
  expect(searchOperations([{ name: "get_epic", description: "Read details" }], "label")).toEqual({
    operations: [],
    total: 0,
  });
});
