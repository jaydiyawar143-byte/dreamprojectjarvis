import { describe, expect, it } from "vitest";
import { useRef, useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { useTypeToCompose } from "../src/hooks/use-type-to-compose";

function Harness({ enabled = true }: { enabled?: boolean }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState("");
  useTypeToCompose(ref, { enabled, insertText: (t) => setValue((v) => v + t) });
  return (
    <div>
      <button>Other</button>
      <input aria-label="other field" />
      <div role="menu"><button role="menuitem">Item</button></div>
      <textarea ref={ref} aria-label="composer" value={value} onChange={(e) => setValue(e.target.value)} />
    </div>
  );
}

describe("useTypeToCompose", () => {
  it("moves focus to the composer when a character is typed on the page", () => {
    render(<Harness />);
    fireEvent.keyDown(document.body, { key: "h" });
    expect(document.activeElement).toBe(screen.getByLabelText("composer"));
  });

  it("leaves other fields, shortcuts, menus and button activation alone", () => {
    render(<Harness />);
    const composer = screen.getByLabelText("composer");
    fireEvent.keyDown(screen.getByLabelText("other field"), { key: "h" });
    fireEvent.keyDown(document.body, { key: "c", ctrlKey: true });
    fireEvent.keyDown(screen.getByRole("menuitem"), { key: "a" });
    fireEvent.keyDown(screen.getByText("Other"), { key: " " });
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(document.activeElement).not.toBe(composer);
  });

  it("puts pasted text into the composer", () => {
    render(<Harness />);
    fireEvent.paste(document.body, { clipboardData: { getData: () => "pasted text" } });
    expect(screen.getByLabelText("composer")).toHaveValue("pasted text");
    expect(document.activeElement).toBe(screen.getByLabelText("composer"));
  });

  it("does nothing while disabled", () => {
    render(<Harness enabled={false} />);
    fireEvent.keyDown(document.body, { key: "h" });
    fireEvent.paste(document.body, { clipboardData: { getData: () => "x" } });
    expect(screen.getByLabelText("composer")).toHaveValue("");
    expect(document.activeElement).not.toBe(screen.getByLabelText("composer"));
  });
});
