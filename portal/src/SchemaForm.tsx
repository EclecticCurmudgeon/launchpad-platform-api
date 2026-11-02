import { useState, type FormEvent } from "react";
import type { JsonSchema, Tool } from "./mcp";

// A form generated from a tool's JSON Schema (its MCP inputSchema): enums
// become dropdowns, arrays of enums checkboxes, booleans a checkbox, the rest
// text inputs with the schema's pattern. Empty optional fields are left out.
// Destructive tools ask you to type the app name before Run.

export const DESTRUCTIVE = new Set(["destroy_environment", "decommission_service"]);

type Values = Record<string, unknown>;

function isDestructive(tool: Tool, values: Values): boolean {
  if (DESTRUCTIVE.has(tool.name)) return values.dryRun !== true;
  return tool.name === "update_service" && Array.isArray(values.confirmRemove) && values.confirmRemove.length > 0;
}

function base(schema: JsonSchema): JsonSchema {
  // zod's optional/nullable can wrap a type in anyOf; use the non-null branch.
  return schema.anyOf?.find((s) => s.type !== "null") ?? schema;
}

function Field(props: {
  name: string;
  schema: JsonSchema;
  required: boolean;
  value: unknown;
  onChange: (v: unknown) => void;
  suggestions?: string[];
}) {
  const s = base(props.schema);
  const label = (
    <span className="label">
      {props.name}
      {props.required ? " *" : ""}
    </span>
  );
  const help = s.description ?? props.schema.description;

  if (s.type === "boolean") {
    return (
      <label className="field checkbox">
        <input type="checkbox" checked={props.value === true} onChange={(e) => props.onChange(e.target.checked)} />
        {label}
        {help && <small>{help}</small>}
      </label>
    );
  }
  if (s.type === "array" && s.items?.enum) {
    const chosen = new Set((props.value as string[] | undefined) ?? []);
    return (
      <fieldset className="field">
        <legend>{label}</legend>
        <div className="choices">
          {s.items.enum.map((opt) => (
            <label key={String(opt)} className="checkbox">
              <input
                type="checkbox"
                checked={chosen.has(String(opt))}
                onChange={(e) => {
                  const next = new Set(chosen);
                  e.target.checked ? next.add(String(opt)) : next.delete(String(opt));
                  props.onChange([...next]);
                }}
              />
              {String(opt)}
            </label>
          ))}
        </div>
        {help && <small>{help}</small>}
      </fieldset>
    );
  }
  if (s.enum) {
    return (
      <label className="field">
        {label}
        <select value={String(props.value ?? "")} required={props.required} onChange={(e) => props.onChange(e.target.value || undefined)}>
          <option value="">{props.required ? "choose…" : "(none)"}</option>
          {s.enum.map((opt) => (
            <option key={String(opt)} value={String(opt)}>
              {String(opt)}
            </option>
          ))}
        </select>
        {help && <small>{help}</small>}
      </label>
    );
  }
  if (s.type === "array" && s.items && !s.items.enum) {
    // A list of plain strings (e.g. secret names): comma-separated.
    const v = (props.value as string[] | undefined) ?? [];
    return (
      <label className="field">
        {label}
        <input
          type="text"
          value={v.join(", ")}
          placeholder="comma-separated"
          onChange={(e) => {
            const list = e.target.value.split(",").map((x) => x.trim()).filter(Boolean);
            props.onChange(list.length ? list : undefined);
          }}
        />
        {help && <small>{help}</small>}
      </label>
    );
  }
  const numeric = s.type === "number" || s.type === "integer";
  const listId = props.suggestions?.length ? `dl-${props.name}` : undefined;
  return (
    <label className="field">
      {label}
      <input
        type={numeric ? "number" : "text"}
        value={props.value === undefined ? "" : String(props.value)}
        required={props.required}
        pattern={s.pattern}
        list={listId}
        onChange={(e) => {
          const raw = e.target.value;
          props.onChange(raw === "" ? undefined : numeric ? Number(raw) : raw);
        }}
      />
      {listId && (
        <datalist id={listId}>
          {props.suggestions!.map((x) => (
            <option key={x} value={x} />
          ))}
        </datalist>
      )}
      {help && <small>{help}</small>}
    </label>
  );
}

export function SchemaForm(props: {
  tool: Tool;
  initial?: Values;
  suggestions?: Record<string, string[]>;
  busy: boolean;
  onRun: (args: Values) => void;
}) {
  const [values, setValues] = useState<Values>(props.initial ?? {});
  const [typed, setTyped] = useState("");
  const props_ = props.tool.inputSchema.properties ?? {};
  const required = new Set(props.tool.inputSchema.required ?? []);
  const destructive = isDestructive(props.tool, values);
  const confirmWord = String(values.appName ?? "");
  const blocked = destructive && (!confirmWord || typed !== confirmWord);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (blocked) return;
    // Leave out empty optional fields (an empty list included), except a list
    // the form was opened with: emptying it is a real choice (e.g. untick
    // every resource).
    const prefilled = new Set(Object.keys(props.initial ?? {}));
    const args = Object.fromEntries(
      Object.entries(values).filter(
        ([k, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0 && !required.has(k) && !prefilled.has(k)),
      ),
    );
    props.onRun(args);
  }

  return (
    <form onSubmit={submit} className="form">
      {props.tool.description && <p className="desc">{props.tool.description}</p>}
      {Object.entries(props_).map(([name, schema]) => (
        <Field
          key={name}
          name={name}
          schema={schema}
          required={required.has(name)}
          value={values[name]}
          suggestions={props.suggestions?.[name]}
          onChange={(v) => setValues((old) => ({ ...old, [name]: v }))}
        />
      ))}
      {destructive && (
        <div className="danger">
          <strong>This deletes resources and their data.</strong> Type the app name
          {confirmWord ? (
            <>
              {" "}
              (<code>{confirmWord}</code>)
            </>
          ) : null}{" "}
          to enable Run.
          <input value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Type the app name to confirm" />
        </div>
      )}
      <button type="submit" disabled={props.busy || blocked} className={destructive ? "danger-button" : undefined}>
        {props.busy ? "Running…" : "Run"}
      </button>
    </form>
  );
}
