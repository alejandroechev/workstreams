import { describe, it, expect } from "vitest";
import { emptyScene, labelOf, live, parseScene, serializeScene, shapeElement, boundText, textElement, boundsOf, overlaps, type Scene, type SketchElement } from "../sketch";
import { applyStep, describeScene, planDraw, planElements, sceneChanges, type DrawPlan } from "../sketch-draw";

/** The scene after every step, the labels typed in full. */
function drawAll(scene: Scene, plan: DrawPlan): SketchElement[] {
  let els = scene.elements;
  for (const s of plan.steps) {
    els = applyStep(els, s);
    if (s.label) els = els.map((e) => (e.id === s.label!.id ? { ...e, text: s.label!.text, originalText: s.label!.text } : e));
  }
  return els;
}

const ok = (p: DrawPlan | string): DrawPlan => {
  if (typeof p === "string") throw new Error(p);
  return p;
};

describe("planDraw: primitives", () => {
  it("draws shapes one at a time, each label typed after its shape, with stable ids from the labels", () => {
    const plan = ok(planDraw(emptyScene(), { elements: [{ type: "rectangle", label: "Login" }, { type: "ellipse", id: "home", label: "Home" }] }));
    const loginId = plan.created[0]!.id;
    expect(loginId).toMatch(/^login-[a-z0-9]{6}$/);
    expect(plan.steps.map((s) => [s.put.map((e) => `${e.type}:${e.id}`).join("+"), s.label?.text ?? ""])).toEqual([
      [`rectangle:${loginId}`, ""],
      [`text:${loginId}-label`, "Login"],
      ["ellipse:home", ""],
      ["text:home-label", "Home"],
    ]);
    const els = drawAll(emptyScene(), plan);
    const login = els.find((e) => e.id === loginId)!;
    expect(login.boundElements).toEqual([{ id: `${loginId}-label`, type: "text" }]);
    expect(labelOf(login, els)).toBe("Login");
    // The second shape goes below the first (no overlap).
    expect(els.find((e) => e.id === "home")!.y).toBeGreaterThan(login.y + login.height);
  });

  it("draws an arrow only after both of its ends, bound to them, its label typed after it", () => {
    const plan = ok(planDraw(emptyScene(), { elements: [{ type: "arrow", from: "a", to: "b", label: "next" }, { type: "rectangle", id: "a", label: "A" }, { type: "rectangle", id: "b", label: "B" }] }));
    const arrowAt = plan.steps.findIndex((s) => s.put.some((e) => e.type === "arrow"));
    const lastEnd = Math.max(...["a", "b"].map((id) => plan.steps.findIndex((s) => s.put.some((e) => e.id === id))));
    expect(arrowAt).toBeGreaterThan(lastEnd);
    const els = drawAll(emptyScene(), plan);
    const arrow = els.find((e) => e.type === "arrow")!;
    expect(arrow.startBinding?.elementId).toBe("a");
    expect(arrow.endBinding?.elementId).toBe("b");
    expect(els.find((e) => e.id === "a")!.boundElements).toContainEqual({ id: arrow.id, type: "arrow" });
    expect(plan.steps[plan.steps.length - 1]!.label?.text).toBe("next");
    expect(plan.created[plan.created.length - 1]!.label).toBe("A → B (next)");
  });

  it("an arrow can name its ends by their labels, or join elements already on the board", () => {
    const scene = { ...emptyScene(), elements: drawAll(emptyScene(), ok(planDraw(emptyScene(), { elements: [{ type: "rectangle", id: "x", label: "Cart" }] }))) };
    const plan = ok(planDraw(scene, { elements: [{ type: "rectangle", label: "Pay" }, { type: "arrow", from: "cart", to: "Pay" }] }));
    expect(plan.created[plan.created.length - 1]!.label).toBe("Cart → Pay");
  });

  it("refuses an arrow to nothing, a taken id, an unknown type", () => {
    expect(planDraw(emptyScene(), { elements: [{ type: "arrow", from: "nope", to: "x" }] })).toMatch(/^ERROR: the arrow's start "nope" isn't on the board/);
    const scene = { ...emptyScene(), elements: [shapeElement("rectangle", "a", 0, 0, 10, 10)] };
    expect(planDraw(scene, { elements: [{ type: "rectangle", id: "a" }] })).toMatch(/already on the board/);
    expect(planDraw(emptyScene(), { elements: [{ type: "blob" as never }] })).toMatch(/unknown element type/);
    expect(planDraw(emptyScene(), {})).toMatch(/give mermaid, elements or components/);
  });

  it("places new content below what's already there", () => {
    const scene = { ...emptyScene(), elements: [shapeElement("rectangle", "old", 0, 0, 100, 100)] };
    const els = drawAll(scene, ok(planDraw(scene, { elements: [{ type: "rectangle", label: "New" }] })));
    expect(els.find((e) => e.id.startsWith("new-"))!.y).toBeGreaterThanOrEqual(160);
  });
});

describe("planDraw: the wireframe kit", () => {
  it("a login form: each component ordinary shapes in its own group, labelled, none overlapping", () => {
    const plan = ok(
      planDraw(emptyScene(), {
        components: [
          { component: "navbar", label: "Acme", items: ["Docs", "Sign up"] },
          { component: "text_input", id: "email", label: "Email" },
          { component: "text_input", id: "password", label: "Password" },
          { component: "checkbox", label: "Remember me" },
          { component: "button", label: "Sign in" },
        ],
      }),
    );
    const els = drawAll(emptyScene(), plan);
    const texts = els.filter((e) => e.type === "text").map((e) => e.text);
    for (const l of ["Email", "Password", "Remember me", "Sign in"]) expect(texts).toContain(l);
    expect(new Set(els.map((e) => e.type))).toEqual(new Set(["rectangle", "text"]));
    const groups = new Map<string, SketchElement[]>();
    for (const e of els) {
      expect(e.groupIds).toHaveLength(1);
      groups.set(e.groupIds![0]!, [...(groups.get(e.groupIds![0]!) ?? []), e]);
    }
    expect(groups.size).toBe(5);
    const boxes = [...groups.values()].map((g) => boundsOf(g)!);
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) expect(overlaps(boxes[i]!, boxes[j]!)).toBe(false);
    expect(plan.created.map((c) => c.type)).toEqual(["navbar", "text_input", "text_input", "checkbox", "button"]);
    expect(plan.created[1]!.id).toBe("email");
  });

  it("every kit component expands", () => {
    const all = ["button", "text_input", "checkbox", "toggle", "select", "card", "list", "table", "navbar", "sidebar", "tabs", "modal", "image", "text_block"] as const;
    const plan = ok(planDraw(emptyScene(), { components: all.map((component) => ({ component, label: component, items: ["One", "Two"], rows: [["A", "B"], ["1", "2"]] })) }));
    expect(plan.created.map((c) => c.type)).toEqual([...all]);
    expect(planDraw(emptyScene(), { components: [{ component: "slider" as never }] })).toMatch(/unknown component/);
  });
});

describe("planElements (Mermaid converted by a page)", () => {
  it("draws the shapes first (labels typed), then the arrows, below what's there", () => {
    const a = shapeElement("rectangle", "m-a", 10, 10, 100, 50, { boundElements: [{ id: "m-at", type: "text" }] });
    const at = boundText(a, "m-at", "Start");
    const b = shapeElement("rectangle", "m-b", 10, 200, 100, 50);
    const arrow = { ...shapeElement("rectangle", "m-arrow", 60, 60, 0, 140), type: "arrow", points: [[0, 0], [0, 140]], startBinding: { elementId: "m-a" }, endBinding: { elementId: "m-b" } } as SketchElement;
    const scene = { ...emptyScene(), elements: [shapeElement("rectangle", "old", 0, 0, 50, 50)] };
    const plan = ok(planElements(scene, [arrow, at, a, b]));
    expect(plan.steps.map((s) => s.put[0]!.id)).toEqual(["m-a", "m-at", "m-b", "m-arrow"]);
    expect(plan.steps[1]!.label).toEqual({ id: "m-at", text: "Start" });
    expect(plan.steps[0]!.put[0]!.y).toBeGreaterThanOrEqual(110);
  });
});

describe("describeScene", () => {
  it("lists elements with ids, labels, positions and sizes, and the connections", () => {
    const plan = ok(planDraw(emptyScene(), { elements: [{ type: "rectangle", id: "a", label: "A", x: 0, y: 0, width: 100, height: 60 }, { type: "rectangle", id: "b", label: "B", x: 300, y: 0, width: 100, height: 60 }, { type: "arrow", id: "a1", from: "a", to: "b", label: "go" }] }));
    const text = describeScene("flow", { ...emptyScene(), elements: drawAll(emptyScene(), plan) });
    expect(text).toContain('- a: rectangle "A" at (0, 0) size 100×60');
    expect(text).toContain('- b: rectangle "B" at (300, 0) size 100×60');
    expect(text).toContain("- a1: A → B (go) — from a to b");
    expect(describeScene("x", emptyScene())).toBe('Sketch board "x" is empty.');
  });
});

describe("sceneChanges", () => {
  it("tells added, moved, removed and relabelled elements apart, by id", () => {
    const header = shapeElement("rectangle", "header", 0, 0, 300, 60, { boundElements: [{ id: "header-label", type: "text" }] });
    const before = { ...emptyScene(), elements: [header, boundText(header, "header-label", "Header"), shapeElement("rectangle", "gone", 0, 100, 50, 50), textElement("note", 0, 300, "Old")] };
    const search = shapeElement("rectangle", "search", 400, 0, 200, 40, { boundElements: [{ id: "search-label", type: "text" }] });
    const after = { ...emptyScene(), elements: [{ ...header, x: 50 }, boundText({ ...header, x: 50 }, "header-label", "Header"), search, boundText(search, "search-label", "Search"), textElement("note", 0, 300, "New")] };
    const c = sceneChanges(before, after);
    expect(c).toMatchObject({ added: 1, removed: 1 });
    expect(c.lines).toContain('added rectangle "Search" (search) at (400, 0) size 200×40');
    expect(c.lines).toContain("removed rectangle gone");
    expect(c.lines.some((l) => l.startsWith('rectangle "Header" (header): moved from (0, 0) to (50, 0)'))).toBe(true);
    expect(c.lines.some((l) => l.includes('text "Old" → "New"'))).toBe(true);
  });
});

describe("planUpdate / planErase (by id)", () => {
  const seeded = () => {
    const plan = planDraw(emptyScene(), { elements: [{ type: "rectangle", id: "sidebar", label: "Sidebar", x: 0, y: 0, width: 300, height: 400 }, { type: "rectangle", id: "btn", label: "Old", x: 400, y: 0, width: 120, height: 40 }, { type: "rectangle", id: "third", x: 400, y: 100, width: 50, height: 50 }, { type: "arrow", id: "a1", from: "sidebar", to: "btn" }] });
    return { ...emptyScene(), elements: drawAll(emptyScene(), ok(plan)) };
  };

  it("resizes in a few frames (its label stays centred, its arrows follow), relabels by typing, restyles", async () => {
    const { planUpdate } = await import("../sketch-draw");
    const scene = seeded();
    const plan = ok(planUpdate(scene, [{ id: "sidebar", width: 200 }, { id: "btn", label: "Save" }, { id: "third", background_color: "#ffc9c9" }]));
    expect(plan.steps.filter((s) => s.put.some((e) => e.id === "sidebar")).length).toBeGreaterThanOrEqual(3);
    const els = drawAll(scene, plan);
    const sidebar = els.find((e) => e.id === "sidebar")!;
    expect(sidebar.width).toBe(200);
    const label = els.find((e) => e.id === "sidebar-label")!;
    expect(label.x + label.width / 2).toBeCloseTo(100, -1);
    const arrow = els.find((e) => e.id === "a1")!;
    expect(arrow.x).toBeLessThanOrEqual(210);
    expect(labelOf(els.find((e) => e.id === "btn")!, els)).toBe("Save");
    expect(plan.steps.some((s) => s.label?.text === "Save")).toBe(true);
    expect(els.find((e) => e.id === "third")!.backgroundColor).toBe("#ffc9c9");
    expect(plan.created.map((c) => c.id)).toEqual(["sidebar", "btn", "third"]);
  });

  it("an unknown id changes nothing", async () => {
    const { planUpdate, planErase } = await import("../sketch-draw");
    expect(planUpdate(seeded(), [{ id: "nope", width: 1 }, { id: "btn", label: "x" }])).toBe('ERROR: no element with id "nope" on the board (read_board lists the ids). Nothing was changed.');
    expect(planErase(seeded(), ["third", "ghost"])).toBe('ERROR: no element with id "ghost" on the board (read_board lists the ids). Nothing was changed.');
  });

  it("erases elements one at a time (with their labels; arrows to them come loose)", async () => {
    const { planErase } = await import("../sketch-draw");
    const scene = seeded();
    const plan = ok(planErase(scene, ["btn"]));
    const els = drawAll(scene, plan);
    expect(live(els).map((e) => e.id).sort()).toEqual(["a1", "sidebar", "sidebar-label", "third"]);
    expect(els.find((e) => e.id === "a1")!.endBinding).toBeNull();
  });
});

describe("review r1 f2: ids never collide across sessions", () => {
  it("generated ids are globally unique: two sessions drawing the same thing on the same scene both keep their elements", async () => {
    const { mergeScenes } = await import("../sketch");
    const a = drawAll(emptyScene(), ok(planDraw(emptyScene(), { elements: [{ type: "rectangle", label: "Login" }], components: [{ component: "button", label: "Go" }] })));
    const b = drawAll(emptyScene(), ok(planDraw(emptyScene(), { elements: [{ type: "rectangle", label: "Login" }], components: [{ component: "button", label: "Go" }] })));
    const ids = (els: SketchElement[]) => els.map((e) => e.id);
    expect(ids(a).filter((id) => ids(b).includes(id))).toEqual([]);
    expect(ids(a)[0]).toMatch(/^login-[a-z0-9]{6}$/);
    const base = serializeScene(emptyScene());
    const merged = parseScene(mergeScenes(base, serializeScene({ ...emptyScene(), elements: a }), serializeScene({ ...emptyScene(), elements: b })));
    expect(merged.elements.length).toBe(a.length + b.length);
  });

  it("an explicit id added by two sessions at once is a clash (no silent drop)", async () => {
    const { sceneClashes } = await import("../sketch");
    const base = serializeScene(emptyScene());
    const disk = serializeScene({ ...emptyScene(), elements: [shapeElement("rectangle", "email", 0, 0, 10, 10)] });
    const mine = serializeScene({ ...emptyScene(), elements: [shapeElement("rectangle", "email", 50, 50, 20, 20)] });
    expect(sceneClashes(base, disk, mine)).toEqual(["email"]);
    expect(sceneClashes(base, disk, disk)).toEqual([]);
  });
});

