// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GovernancePicker, type PickerOption } from "./GovernancePicker";

const options: PickerOption[] = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf"]
  .map(value => ({ value, label: value.toUpperCase() }));

async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await Promise.resolve();
    await new Promise(resolve => window.setTimeout(resolve, 0));
  }
}

function button(scope: ParentNode, name: string) {
  const found = [...scope.querySelectorAll("button")].find(item => item.textContent?.trim() === name);
  if (!found) throw new Error(`No button ${name}`);
  return found as HTMLButtonElement;
}

describe("GovernancePicker", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onChange = vi.fn();

  async function mount(props: Partial<Parameters<typeof GovernancePicker>[0]> = {}) {
    onChange.mockReset();
    flushSync(() => root.render(
      <GovernancePicker title="Skills" ariaLabel="Picker" selected={[]} options={options} onChange={onChange} {...props} />,
    ));
    await settle();
  }
  const dialog = () => document.querySelector<HTMLElement>("[role=dialog]")!;
  const checkbox = (name: string) => dialog().querySelector<HTMLElement>(`[role=checkbox][aria-label="${name}"]`);
  const optionNames = () => [...dialog().querySelectorAll<HTMLElement>("[role=checkbox]")]
    .map(item => item.getAttribute("aria-label")).filter(name => name !== "Select all");
  async function open() {
    const opener = [...container.querySelectorAll("button")].find(item => /^(Choose…|Change \(\d+\))$/.test(item.textContent?.trim() ?? ""));
    opener!.click();
    await settle();
  }
  async function typeInto(input: HTMLInputElement, value: string) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
  });

  it("opens a window listing every option, none ticked", async () => {
    await mount();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    await open();
    expect(dialog().textContent).toContain("Skills");
    expect(optionNames()).toEqual(options.map(option => option.label));
    expect(dialog().querySelectorAll("[role=checkbox][aria-checked=true]")).toHaveLength(0);
  });

  it("search filters the list and Select all then applies to the found options only", async () => {
    await mount({ selected: ["golf"] });
    await open();
    await typeInto(dialog().querySelector<HTMLInputElement>("input[type=search]")!, "o");
    expect(optionNames()).toEqual(["BRAVO", "ECHO", "FOXTROT", "GOLF"]);
    expect(dialog().textContent).toContain("Select all found (4)");
    checkbox("Select all")!.click();
    await settle();
    expect(onChange).toHaveBeenLastCalledWith(["bravo", "echo", "foxtrot", "golf"]);
  });

  it("shows a message when nothing matches the search", async () => {
    await mount();
    await open();
    await typeInto(dialog().querySelector<HTMLInputElement>("input[type=search]")!, "zzz");
    expect(optionNames()).toEqual([]);
    expect(dialog().textContent).toContain("Nothing matches the search.");
  });

  it("Select all selects every visible option in option order, whatever was ticked before", async () => {
    await mount({ selected: ["delta", "bravo"] });
    await open();
    checkbox("Select all")!.click();
    await settle();
    expect(onChange).toHaveBeenLastCalledWith(options.map(option => option.value));
  });

  it("ticking one option keeps option order, not click order", async () => {
    await mount({ selected: ["delta"] });
    await open();
    checkbox("BRAVO")!.click();
    await settle();
    expect(onChange).toHaveBeenLastCalledWith(["bravo", "delta"]);
  });

  it("unticks everything when Select all is clicked while all are selected", async () => {
    await mount({ selected: options.map(option => option.value) });
    await open();
    checkbox("Select all")!.click();
    await settle();
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it("keeps a selected value that is no longer offered, listed first, and lets it be removed", async () => {
    await mount({ selected: ["retired", "bravo"] });
    expect(container.textContent).toContain("retired");
    await open();
    expect(optionNames()[0]).toBe("retired");
    expect(dialog().textContent).toContain("Not in the list");
    expect(checkbox("retired")!.getAttribute("aria-checked")).toBe("true");
    checkbox("retired")!.click();
    await settle();
    expect(onChange).toHaveBeenLastCalledWith(["bravo"]);
  });

  it("removes a value from its chip", async () => {
    await mount({ selected: ["retired", "bravo"] });
    container.querySelector<HTMLElement>('button[aria-label="Remove retired"]')!.click();
    await settle();
    expect(onChange).toHaveBeenLastCalledWith(["bravo"]);
  });

  it("offers no custom input unless allowCustom is set", async () => {
    await mount({ selected: ["bravo"] });
    await open();
    expect(dialog().querySelector('input[aria-label="Add a value that is not in the list"]')).toBeNull();
  });

  it("adds a trimmed custom value when allowCustom is set, and ignores a duplicate", async () => {
    await mount({ selected: ["bravo"], allowCustom: true });
    await open();
    const input = dialog().querySelector<HTMLInputElement>('input[aria-label="Add a value that is not in the list"]')!;
    expect(button(dialog(), "Add").disabled).toBe(true);
    await typeInto(input, "  my-model  ");
    button(dialog(), "Add").click();
    await settle();
    expect(onChange).toHaveBeenLastCalledWith(["bravo", "my-model"]);

    onChange.mockClear();
    await typeInto(input, "bravo");
    button(dialog(), "Add").click();
    await settle();
    expect(onChange).not.toHaveBeenCalled();
  });
});
