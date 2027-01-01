import { useEffect, useState, type ComponentType } from "react";
import "./circleWalletDiagnostic.css";

function WalletCheckUnavailable() {
  return (
    <main className="walletDiagnostic">
      <a href="/">Back to Shadow</a>
      <h1>Check your Circle wallet</h1>
      <p role="alert">The wallet check could not load. No wallet request was made.</p>
      <button type="button" onClick={() => window.location.reload()}>Reload wallet check</button>
    </main>
  );
}

export function WalletCheckRoute() {
  const [Check, setCheck] = useState<ComponentType | null>(null);
  useEffect(() => {
    let active = true;
    void import("./CircleWalletDiagnostic")
      .catch(() => null)
      .then(diagnostic => {
        if (active) setCheck(() => diagnostic?.CircleWalletDiagnostic ?? WalletCheckUnavailable);
      });
    return () => { active = false; };
  }, []);

  if (Check) return <Check />;
  return <main className="walletDiagnostic"><p role="status">Loading wallet check…</p></main>;
}
