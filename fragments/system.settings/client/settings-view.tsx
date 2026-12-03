import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@statewalker/ui.view.shadcn";
import { type ComponentType, useEffect, useState } from "react";
import type {
  FragmentSettings,
  Settings,
  SettingsField,
  SettingsPage,
  SettingsSecrets,
  SettingsSecretsState,
  SettingsState,
  SettingValue,
} from "../src/index.js";

/**
 * The settings view: every enabled fragment's page, each setting a shadcn control rendered from
 * its schema (a choice for `enum`, a checkbox for a boolean, a field for a string or a number).
 * A value is stored as it changes; one the schema refuses is shown with the reason, not stored.
 */
export function SettingsView({ settings }: { settings: Settings }) {
  const [state, setState] = useState<SettingsState>(() => settings.state());
  // A new object on every call, so the view re-renders on a language change too.
  useEffect(() => settings.observe((next) => setState({ ...next })), [settings]);
  const secrets = useSecrets(settings.secrets);
  return (
    <div data-testid="settings-view" className="flex flex-col gap-4 overflow-auto p-4">
      {state.pages.length === 0 && (secrets?.fragments.length ?? 0) === 0 && (
        <p className="m-0 text-sm text-muted-foreground">
          {settings.text("view.empty", "No fragment has settings.")}
        </p>
      )}
      {state.pages.map((page) => (
        <SettingsPageCard
          key={page.fragment}
          page={page}
          values={state.values[page.fragment] ?? {}}
          scoped={settings.of(page.fragment)}
          text={settings.text}
        />
      ))}
      {settings.secrets &&
        secrets?.fragments.map((entry) => (
          <SecretsCard
            key={`secrets:${entry.fragment}`}
            entry={entry}
            status={secrets.status}
            scope={(settings.secrets as SettingsSecrets).of(entry.fragment)}
            text={settings.text}
          />
        ))}
    </div>
  );
}

/** The fragments' secrets as they change, or undefined when the host wired none. */
function useSecrets(secrets: SettingsSecrets | undefined): SettingsSecretsState | undefined {
  const [state, setState] = useState(() => secrets?.state());
  useEffect(() => secrets?.observe((next) => setState(next)), [secrets]);
  return state;
}

type SecretsEntry = SettingsSecretsState["fragments"][number];

/**
 * A fragment's declared secrets (statewalker-root#265): each one entered here goes to the vault,
 * under the fragment's namespace, and reaches only its server half. A value is never shown: the
 * card says whether one is set.
 */
function SecretsCard({
  entry,
  status,
  scope,
  text,
}: {
  entry: SecretsEntry;
  status: SettingsSecretsState["status"];
  scope: ReturnType<SettingsSecrets["of"]>;
  text: Settings["text"];
}) {
  const notice =
    status === "unlocked"
      ? undefined
      : status === "locked"
        ? text("view.secrets.locked", "Unlock the vault to enter secrets.")
        : status === "absent"
          ? text("view.secrets.absent", "Create the vault to enter secrets.")
          : text("view.secrets.corrupt", "The vault cannot be read: secrets cannot be entered.");
  return (
    <Card data-testid="settings-secrets" data-fragment={entry.fragment} data-vault={status}>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          {text("view.secrets.title", "Secrets")}: {entry.fragment}
        </CardTitle>
        <CardDescription>
          {text(
            "view.secrets.description",
            "Kept encrypted in the vault, and given only to this fragment's server half.",
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {notice && (
          <p data-testid="settings-secrets-notice" className="m-0 text-sm text-muted-foreground">
            {notice}
          </p>
        )}
        {entry.secrets.map((secret) => (
          <SecretControl
            key={secret.name}
            id={`secret-${entry.fragment}-${secret.name}`}
            secret={secret}
            enabled={status === "unlocked"}
            scope={scope}
            text={text}
          />
        ))}
      </CardContent>
    </Card>
  );
}

function SecretControl({
  id,
  secret,
  enabled,
  scope,
  text,
}: {
  id: string;
  secret: SecretsEntry["secrets"][number];
  enabled: boolean;
  scope: ReturnType<SettingsSecrets["of"]>;
  text: Settings["text"];
}) {
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
      setValue("");
      setProblem(undefined);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  const describedBy = secret.description ? `${id}-description` : undefined;
  return (
    <div className="flex flex-col gap-1.5" data-secret={secret.name} data-set={secret.set}>
      <div className="flex items-center gap-2">
        <Label htmlFor={id}>{secret.title}</Label>
        {secret.set !== undefined && (
          <span data-testid="secret-status" className="text-xs text-muted-foreground">
            {secret.set ? text("view.secrets.set", "Set") : text("view.secrets.unset", "Not set")}
          </span>
        )}
      </div>
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (value !== "") void run(() => scope.put(secret.name, value));
        }}
      >
        <Input
          id={id}
          className="w-64"
          type="password"
          autoComplete="off"
          value={value}
          disabled={!enabled || busy}
          aria-describedby={describedBy}
          onChange={(event) => setValue(event.target.value)}
        />
        <Button type="submit" size="sm" disabled={!enabled || busy || value === ""}>
          {text("view.secrets.save", "Save")}
        </Button>
        {secret.set && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!enabled || busy}
            onClick={() => void run(() => scope.delete(secret.name))}
          >
            {text("view.secrets.clear", "Clear")}
          </Button>
        )}
      </form>
      {secret.description && (
        <p id={describedBy} className="m-0 text-xs text-muted-foreground">
          {secret.description}
        </p>
      )}
      {problem && (
        <p role="alert" className="m-0 text-xs text-destructive">
          {problem}
        </p>
      )}
    </div>
  );
}

function SettingsPageCard({
  page,
  values,
  scoped,
  text,
}: {
  page: SettingsPage;
  values: Readonly<Record<string, SettingValue>>;
  scoped: FragmentSettings;
  text: Settings["text"];
}) {
  return (
    <Card data-testid="settings-page" data-fragment={page.fragment}>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          {page.title}
        </CardTitle>
        {page.description && <CardDescription>{page.description}</CardDescription>}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {page.fields.map((field) => (
          <SettingControl
            key={field.key}
            id={`setting-${page.fragment}-${field.key}`}
            field={field}
            value={values[field.key]}
            scoped={scoped}
            text={text}
          />
        ))}
        <div>
          <Button type="button" variant="outline" size="sm" onClick={() => scoped.reset()}>
            {text("view.reset", "Reset to defaults")}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function SettingControl({
  id,
  field,
  value,
  scoped,
  text,
}: {
  id: string;
  field: SettingsField;
  value: SettingValue | undefined;
  scoped: FragmentSettings;
  text: Settings["text"];
}) {
  const [problem, setProblem] = useState<string>();
  function store(next: unknown) {
    try {
      scoped.set(field.key, next);
      setProblem(undefined);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    }
  }
  const describedBy = field.description ? `${id}-description` : undefined;
  return (
    <div className="flex flex-col gap-1.5" data-setting={field.key}>
      {field.type === "boolean" ? (
        <div className="flex items-center gap-2">
          <input
            id={id}
            type="checkbox"
            className="size-4 accent-primary"
            checked={value === true}
            aria-describedby={describedBy}
            onChange={(event) => store(event.target.checked)}
          />
          <Label htmlFor={id}>{field.title}</Label>
        </div>
      ) : (
        <>
          <Label htmlFor={id}>{field.title}</Label>
          {field.enum ? (
            <Choice
              id={id}
              field={field}
              value={value}
              onChange={store}
              placeholder={text("view.choose", "Choose")}
            />
          ) : (
            <TextField id={id} field={field} value={value} onChange={store} />
          )}
        </>
      )}
      {field.description && (
        <p id={describedBy} className="m-0 text-xs text-muted-foreground">
          {field.description}
        </p>
      )}
      {problem && (
        <p role="alert" className="m-0 text-xs text-destructive">
          {problem}
        </p>
      )}
    </div>
  );
}

interface ControlProps {
  id: string;
  field: SettingsField;
  value: SettingValue | undefined;
  onChange: (value: unknown) => void;
}

/**
 * An `enum`: a shadcn Select over the values, each shown by its label (Radix takes strings: the
 * values are matched back by position).
 */
function Choice({
  id,
  field,
  value,
  onChange,
  placeholder,
}: ControlProps & { placeholder: string }) {
  const options = field.enum ?? [];
  const index = options.indexOf(value as string | number);
  return (
    <Select
      value={index < 0 ? "" : String(index)}
      onValueChange={(picked) => onChange(options[Number(picked)])}
    >
      <SelectTrigger id={id} className="w-64">
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((option, i) => (
          <SelectItem key={String(option)} value={String(i)}>
            {field.enumTitles?.[i] ?? String(option)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** A string or a number: a field, its text kept while it is being typed, stored as it changes. */
function TextField({ id, field, value, onChange }: ControlProps) {
  const numeric = field.type === "number" || field.type === "integer";
  const [text, setText] = useState(value === undefined ? "" : String(value));
  // A value changed elsewhere (a reset) shows; the text being typed stays while it matches.
  useEffect(() => {
    setText((current) => {
      const shown = value === undefined ? "" : String(value);
      return numeric && current !== "" && Number(current) === value ? current : shown;
    });
  }, [value, numeric]);
  return (
    <Input
      id={id}
      className="w-64"
      type={numeric ? "number" : "text"}
      value={text}
      onChange={(event) => {
        setText(event.target.value);
        const raw = event.target.value;
        onChange(numeric ? (raw.trim() === "" ? undefined : Number(raw)) : raw);
      }}
    />
  );
}

/**
 * The fragment's client module, bound to the model: what its view extension's reference
 * (`./index.js`, `SettingsView`) resolves to in the host.
 */
export function settingsModule(settings: Settings): Record<string, unknown> {
  const View: ComponentType = () => <SettingsView settings={settings} />;
  return { SettingsView: View };
}
