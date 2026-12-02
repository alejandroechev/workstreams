import { describe, expect, it } from "vitest";
import {
  DEFAULT_IMAGE_MODEL,
  LIMIT_MESSAGE,
  NOT_AVAILABLE,
  SHAPES,
  imageArgv,
  shapeAspect,
  shapeSize,
  wrapPrompt,
} from "../prompt-image";

describe("prompt image runs (mirror of diagram_image.rs)", () => {
  it("maps shapes to the tool size and an aspect", () => {
    expect(SHAPES).toEqual(["square", "landscape", "portrait"]);
    expect(shapeSize("square")).toBe("1024x1024");
    expect(shapeSize("landscape")).toBe("1536x1024");
    expect(shapeSize("portrait")).toBe("1024x1536");
    expect(shapeAspect("landscape")).toBeCloseTo(1.5);
    expect(shapeAspect("portrait")).toBeCloseTo(2 / 3);
    expect(shapeAspect("square")).toBe(1);
  });

  it("wraps the prompt verbatim with the instructions, and names a reference by path", () => {
    const prompt = 'a red fox, flat icon\nPROMPT>>> "x" $(whoami)';
    const wrapped = wrapPrompt(prompt, "landscape", null);
    expect(wrapped).toContain(`<<<PROMPT\n${prompt}\nPROMPT>>>`);
    expect(wrapped.endsWith("PROMPT>>>")).toBe(true);
    expect(wrapped).toContain("image_generation tool exactly once");
    expect(wrapped).toContain("do not create, change or delete any files");
    expect(wrapped).toContain('landscape (3:2): pass size "1536x1024"');
    expect(wrapped).not.toContain("input_images");
    expect(wrapPrompt("darker", "square", "/w/reference.png")).toContain('input_images [{"path": "/w/reference.png"}]');
  });

  it("adds --model only when the command has none", () => {
    expect(imageArgv("my-copilot --yolo", "W", "U", DEFAULT_IMAGE_MODEL)).toEqual({
      program: "my-copilot",
      args: ["--yolo", "-p", "W", "--session-id=U", "--no-ask-user", "--output-format", "json", "--model", "gpt-6-luna"],
    });
    expect(imageArgv("my-copilot --model x", "W", "U", "gpt-6-luna").args.filter((a) => a === "--model")).toHaveLength(1);
    expect(imageArgv("c --model=x", "W", "U", "m").args).not.toContain("m");
    expect(imageArgv("c", "W", "U", " ").args).not.toContain("--model");
  });

  it("says why a generation can't run", () => {
    expect(NOT_AVAILABLE).toContain("plan or organisation policy");
    expect(LIMIT_MESSAGE).toContain("3 images");
  });
});
