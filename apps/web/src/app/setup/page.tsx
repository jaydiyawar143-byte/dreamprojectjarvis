"use client";

// First-run setup: pick a provider, paste a key, done. The server checks the
// key with the provider before saving it.
import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { getAIKeyStatus, removeAIKey, saveAIKey, type AIKeyStatus } from "@/lib/api";
import { Button } from "@/components/ui/primitives";

const PROVIDERS = {
  nvidia: { label: "NVIDIA (free)", url: "https://build.nvidia.com", hint: "Sign in, pick a model, press Get API Key." },
  openai: { label: "OpenAI (paid)", url: "https://platform.openai.com/api-keys", hint: "Create a new secret key." },
} as const;

type ProviderId = keyof typeof PROVIDERS;

export default function SetupPage() {
  const router = useRouter();
  const [status, setStatus] = useState<AIKeyStatus | null>(null);
  const [provider, setProvider] = useState<ProviderId>("nvidia");
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getAIKeyStatus()
      .then((res) => (res.data ? setStatus(res.data) : setError(res.error?.message ?? "Could not load setup.")))
      .catch(() => setError("Could not reach the server."));
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await saveAIKey({ provider, apiKey: apiKey.trim() });
      if (res.success) {
        setApiKey("");
        router.push("/dashboard");
        return;
      }
      setError(res.error?.message ?? "The key could not be saved.");
    } catch {
      setError("Could not reach the server.");
    }
    setBusy(false);
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-950 p-4 text-gray-100">
      <form onSubmit={submit} className="w-full max-w-md space-y-5 rounded-2xl border border-white/10 bg-white/5 p-6">
        <header>
          <h1 className="text-xl font-semibold">Set up your JARVIS</h1>
          <p className="mt-1 text-sm text-gray-400">Choose an AI provider and paste your key. It is stored encrypted.</p>
        </header>

        {status?.configured && (
          <p className="text-sm text-emerald-400">
            Connected: {status.provider ? PROVIDERS[status.provider].label : ""}. Saving a new key replaces it.
          </p>
        )}

        <fieldset className="grid grid-cols-2 gap-2">
          <legend className="sr-only">AI provider</legend>
          {(Object.keys(PROVIDERS) as ProviderId[]).map((id) => (
            <label
              key={id}
              className={`cursor-pointer rounded-lg border p-3 text-center text-sm ${provider === id ? "border-cyan-400 bg-cyan-400/10" : "border-white/10"}`}
            >
              <input type="radio" name="provider" className="sr-only" checked={provider === id} onChange={() => setProvider(id)} />
              {PROVIDERS[id].label}
            </label>
          ))}
        </fieldset>

        <div>
          <label htmlFor="api-key" className="text-sm">API key</label>
          <input
            id="api-key"
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            className="mt-1 w-full rounded-lg border border-white/10 bg-black/40 p-2 text-sm"
          />
          <p className="mt-1 text-xs text-gray-400">
            <a href={PROVIDERS[provider].url} target="_blank" rel="noreferrer" className="underline">
              Get a key
            </a>
            . {PROVIDERS[provider].hint}
          </p>
        </div>

        {error && <p role="alert" className="text-sm text-red-400">{error}</p>}

        <Button type="submit" disabled={busy || apiKey.trim().length < 10}>
          {busy ? "Checking key…" : "Save and continue"}
        </Button>

        <div className="flex justify-between text-xs text-gray-400">
          <Link href="/dashboard" className="underline">Back to dashboard</Link>
          {status?.configured && (
            <button
              type="button"
              className="underline"
              onClick={() => removeAIKey().then((res) => res.data && setStatus(res.data))}
            >
              Remove my key
            </button>
          )}
        </div>
      </form>
    </main>
  );
}
