"use client";

import { motion } from "framer-motion";
import { useEffect, useState } from "react";
import { trackLeadWithMatching } from "../MetaPixel";
import { trackStep } from "@/lib/track";
import { BRAND } from "@/lib/brand";
import type { Answers, Verdict } from "@/lib/types";

interface Props {
  answers: Answers;
  verdict: Verdict;
  onSubmitted: (result: { stored: boolean; firstName: string }) => void;
  // Mode "gated" — n'expose pas le verdict via le titre et utilise
  // toujours leadType=evaluation (la promesse de non-stockage si
  // défavorable reste honorée côté API).
  gated?: boolean;
}

// Attribution Meta : fbclid (URL ou cookie _fbc) + cookies _fbc/_fbp.
function getFbData(): { fbclid?: string; fbc?: string; fbp?: string } {
  if (typeof window === "undefined") return {};
  try {
    const cookie = (n: string) =>
      document.cookie.split("; ").find((c) => c.startsWith(n + "="))?.split("=")[1];
    const fbc = cookie("_fbc");
    const fbp = cookie("_fbp");
    let fbclid = new URLSearchParams(window.location.search).get("fbclid") ?? undefined;
    // Cookie _fbc = "fb.1.<timestamp>.<fbclid>" — repli si l'URL n'a plus le param.
    if (!fbclid && fbc) fbclid = fbc.split(".")[3] || undefined;
    return { fbclid, fbc: fbc ? decodeURIComponent(fbc) : undefined, fbp };
  } catch {
    return {};
  }
}

export default function ContactForm({ answers, verdict, onSubmitted, gated }: Props) {
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [consent, setConsent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Vérification du téléphone par SMS (après les coordonnées).
  const [verifyPhase, setVerifyPhase] = useState(false);
  const [maskedPhone, setMaskedPhone] = useState("");
  const [code, setCode] = useState("");
  const [sendingCode, setSendingCode] = useState(false);
  const [checkingCode, setCheckingCode] = useState(false);
  const [resendIn, setResendIn] = useState(0);

  useEffect(() => {
    if (resendIn <= 0) return;
    const t = setTimeout(() => setResendIn((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [resendIn]);

  // Étape « coordonnées » : le formulaire de contact est affiché.
  useEffect(() => {
    trackStep("coordonnees");
  }, []);

  const handleSubmit = async () => {
    setError(null);
    if (!firstName.trim()) return setError("Votre prénom est requis.");
    if (!lastName.trim()) return setError("Votre nom est requis.");
    if (!email.trim()) return setError("Votre courriel est requis.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return setError("Format de courriel invalide.");
    }
    if (!phone.trim()) return setError("Votre téléphone est requis.");
    // Validation téléphone : 10 chiffres valides (Amérique du Nord)
    if (!isPlausiblePhone(phone)) {
      return setError("Numéro de téléphone invalide. Entrez un numéro à 10 chiffres.");
    }
    if (!consent) return setError("Merci de cocher la case de consentement.");

    await requestCode("sms");
  };

  // Envoie le code par texto (ou appel). Si Twilio n'est pas configuré,
  // le serveur répond `skipped` et on soumet directement.
  const requestCode = async (channel: "sms" | "call") => {
    setSendingCode(true);
    setError(null);
    try {
      const res = await fetch("/api/verify-phone/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: phone.trim(), channel }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setError(data.error ?? "Impossible d'envoyer le code. Vérifiez votre numéro.");
        return;
      }
      if (data.skipped) {
        await submitLead();
        return;
      }
      setMaskedPhone(data.maskedPhone ?? phone.trim());
      setCode("");
      setVerifyPhase(true);
      setResendIn(30);
      trackStep("verification_tel");
    } catch {
      setError("Une erreur est survenue. Réessayez dans quelques secondes.");
    } finally {
      setSendingCode(false);
    }
  };

  // Valide le code, puis soumet le lead avec le jeton signé.
  const checkCode = async (value: string) => {
    if (checkingCode) return;
    setCheckingCode(true);
    setError(null);
    try {
      const res = await fetch("/api/verify-phone/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: phone.trim(), code: value }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setError(data.error ?? "Ce code n'est pas le bon.");
        setCode("");
        return;
      }
      await submitLead(data.verificationToken);
    } catch {
      setError("Une erreur est survenue. Réessayez dans quelques secondes.");
    } finally {
      setCheckingCode(false);
    }
  };

  const submitLead = async (verificationToken?: string) => {
    setSubmitting(true);
    try {
      // Mode gated : la personne s'est engagée à recevoir l'analyse
      // avant de voir le verdict — on garde toujours leadType=evaluation
      // (et la promesse de non-stockage côté API s'applique si défavorable).
      // Mode standard : on bascule sur market_info pour les défavorables
      // (newsletter consentie explicitement).
      const leadType =
        gated || verdict !== "defavorable" ? "evaluation" : "market_info";
      const res = await fetch("/api/lead", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          firstName: firstName.trim(),
          lastName: lastName.trim(),
          email: email.trim(),
          phone: phone.trim() || undefined,
          consent,
          answers,
          leadType,
          verificationToken,
          ...getFbData(),
        }),
      });
      const data = await res.json();

      // Refusé par le serveur (numéro non vérifié ou invalide) : pas de Lead.
      if (!res.ok) {
        setError(data.error ?? "Une erreur est survenue. Réessayez dans quelques secondes.");
        if (data.needsVerification) setVerifyPhase(false);
        setSubmitting(false);
        return;
      }

      // Meta Pixel — Lead standard avec Advanced Matching
      trackLeadWithMatching(
        {
          email: email.trim(),
          phone: phone.trim() || undefined,
          firstName: firstName.trim(),
          lastName: lastName.trim(),
        },
        {
          content_category: "real_estate_evaluation",
          verdict,
          currency: "CAD",
        }
      );

      trackStep("soumis");

      onSubmitted({
        stored: !!data.stored,
        firstName: firstName.trim(),
      });
    } catch {
      setError("Une erreur est survenue. Réessaie dans quelques secondes.");
      setSubmitting(false);
    }
  };

  return (
    <motion.section
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.6, delay: 0.3 }}
      className="
        mt-12
        rounded-3xl p-6 sm:p-8
        bg-[var(--color-brand-100)]/[0.04]
        border border-[var(--color-slate-accent)]/20
        shadow-[0_30px_80px_-30px_rgba(0,0,0,0.8)]
      "
    >
      <div className="flex items-center gap-2 mb-1">
        <span className="w-1 h-1 rounded-full bg-[var(--color-gold)]" />
        <span className="text-[11px] uppercase tracking-[0.18em] text-[var(--color-gold-soft)]">
          {gated
            ? "Débloquer mon analyse"
            : verdict === "defavorable"
            ? "Mises à jour du marché"
            : "Analyse gratuite"}
        </span>
      </div>

      <h3 className="font-serif text-2xl sm:text-3xl text-[var(--color-brand-100)] leading-tight text-balance">
        {gated
          ? "Où voulez-vous recevoir votre analyse gratuite ?"
          : verdict === "defavorable"
          ? "Voulez-vous recevoir les ventes récentes de votre secteur ?"
          : "Où voulez-vous recevoir une analyse gratuite de votre propriété ?"}
      </h3>
      <p className="mt-2 text-sm sm:text-base text-slate-400 leading-relaxed">
        {gated
          ? "Vous recevrez ici une analyse complète, complètement gratuite."
          : verdict === "defavorable"
          ? "On vous envoie une mise à jour quand le marché de votre secteur bouge — sans pression."
          : "Recevez votre plan personnalisé pour vendre votre propriété."}
      </p>

      {verifyPhase ? (
        <VerifyBlock
          maskedPhone={maskedPhone}
          code={code}
          checking={checkingCode || submitting}
          resendIn={resendIn}
          sendingCode={sendingCode}
          error={error}
          onChange={(v) => {
            setCode(v);
            setError(null);
            if (v.length === 6) checkCode(v);
          }}
          onConfirm={() => checkCode(code)}
          onResend={(channel) => requestCode(channel)}
          onEditPhone={() => {
            setVerifyPhase(false);
            setCode("");
            setError(null);
          }}
        />
      ) : (
      <>
      <div className="mt-6 space-y-3">
        <Field
          label="Courriel"
          required
          type="email"
          autoComplete="email"
          value={email}
          onChange={setEmail}
          placeholder="marie@exemple.ca"
        />
        <Field
          label="Votre prénom"
          required
          autoComplete="given-name"
          value={firstName}
          onChange={setFirstName}
          placeholder="Marie"
        />
        <Field
          label="Votre nom"
          required
          autoComplete="family-name"
          value={lastName}
          onChange={setLastName}
          placeholder="Tremblay"
        />
        <Field
          label="Téléphone"
          required
          type="tel"
          autoComplete="tel"
          value={phone}
          onChange={setPhone}
          placeholder="(514) 555-1234"
          helper="Vous recevrez un code par texto pour confirmer votre numéro."
        />
      </div>

      <label className="flex items-start gap-3 cursor-pointer group select-none mt-5">
        <span className="relative shrink-0 mt-0.5">
          <input
            type="checkbox"
            checked={consent}
            onChange={(e) => setConsent(e.target.checked)}
            className="peer sr-only"
          />
          <span className="block w-5 h-5 rounded-md border border-[var(--color-slate-accent)]/40 bg-[var(--color-brand-100)]/[0.05] peer-checked:bg-[var(--color-gold)] peer-checked:border-[var(--color-gold-soft)] transition-colors" />
          <svg
            className="absolute inset-0 m-auto w-3 h-3 text-white opacity-0 peer-checked:opacity-100 transition-opacity"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="M2 6.5L4.5 9L10 3.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
        <span className="text-xs sm:text-sm text-slate-400 leading-relaxed">
          {!gated && verdict === "defavorable" ? (
            <>
              J&apos;accepte de recevoir les mises à jour du marché de mon secteur
              par courriel. <span className="text-[var(--color-gold-soft)]">Aucun courtier
              ne va m&apos;appeler — c&apos;est juste de l&apos;information.</span>
            </>
          ) : (
            <>
              J&apos;accepte que {BRAND.teamName} m&apos;envoie mon analyse gratuite
              et puisse me contacter au sujet de mon évaluation.
            </>
          )}
        </span>
      </label>

      {error && <p className="mt-3 text-sm text-rose-600 text-center">{error}</p>}

      <button
        type="button"
        onClick={handleSubmit}
        disabled={submitting || sendingCode}
        className="
          mt-6 w-full
          inline-flex items-center justify-center gap-2
          px-6 py-4 rounded-full text-base font-semibold
          bg-gradient-to-b from-[var(--color-gold-soft)] to-[var(--color-gold)]
          text-white
          shadow-[0_15px_40px_-10px_rgba(102,0,0,0.5)]
          hover:shadow-[0_20px_50px_-10px_rgba(102,0,0,0.65)]
          disabled:opacity-60 disabled:cursor-not-allowed
          transition-all
        "
      >
        {submitting || sendingCode ? (
          <>
            <Spinner /> {sendingCode ? "Envoi du code…" : "Envoi en cours…"}
          </>
        ) : (
          <>
            {gated
              ? "Voir mes résultats"
              : verdict === "defavorable"
              ? "Recevoir les mises à jour"
              : "Recevoir mon analyse gratuite"}
            <svg className="w-4 h-4" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M5 10h10M11 6l4 4-4 4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </>
        )}
      </button>
      </>
      )}
    </motion.section>
  );
}

function isPlausiblePhone(value: string): boolean {
  let d = value.replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  return d.length === 10 && /^[2-9]\d{2}[2-9]/.test(d);
}

interface VerifyBlockProps {
  maskedPhone: string;
  code: string;
  checking: boolean;
  resendIn: number;
  sendingCode: boolean;
  error: string | null;
  onChange: (v: string) => void;
  onConfirm: () => void;
  onResend: (channel: "sms" | "call") => void;
  onEditPhone: () => void;
}

function VerifyBlock({
  maskedPhone,
  code,
  checking,
  resendIn,
  sendingCode,
  error,
  onChange,
  onConfirm,
  onResend,
  onEditPhone,
}: VerifyBlockProps) {
  const linkCls =
    "text-slate-400 underline-offset-4 hover:underline hover:text-[var(--color-brand-100)] disabled:opacity-50 disabled:no-underline transition-colors";
  return (
    <div className="mt-6">
      <p className="text-sm sm:text-base text-[var(--color-brand-100)]">
        Confirmez votre numéro
      </p>
      <p className="mt-1 text-sm text-slate-400 leading-relaxed">
        Nous venons de vous envoyer un code à 6 chiffres au {maskedPhone}. Entrez-le pour
        recevoir votre analyse.
      </p>
      <input
        autoFocus
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]*"
        maxLength={6}
        disabled={checking}
        value={code}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 6))}
        placeholder="••••••"
        aria-label="Code de vérification"
        className="
          mt-4 w-full glass-card rounded-xl px-4 py-4
          text-center text-3xl tracking-[0.6em]
          text-[var(--color-brand-100)] placeholder:text-slate-400/50
          disabled:opacity-60 transition-colors
        "
      />

      {error && <p className="mt-3 text-sm text-rose-600 text-center">{error}</p>}

      <button
        type="button"
        onClick={onConfirm}
        disabled={code.length !== 6 || checking}
        className="
          mt-5 w-full
          inline-flex items-center justify-center gap-2
          px-6 py-4 rounded-full text-base font-semibold
          bg-gradient-to-b from-[var(--color-gold-soft)] to-[var(--color-gold)]
          text-white
          shadow-[0_15px_40px_-10px_rgba(102,0,0,0.5)]
          disabled:opacity-60 disabled:cursor-not-allowed
          transition-all
        "
      >
        {checking ? (
          <>
            <Spinner /> Vérification…
          </>
        ) : (
          "Confirmer mon numéro"
        )}
      </button>

      <div className="mt-4 flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-xs sm:text-sm">
        <button type="button" onClick={() => onResend("sms")} disabled={resendIn > 0 || sendingCode} className={linkCls}>
          {resendIn > 0 ? `Renvoyer le code (${resendIn} s)` : "Renvoyer le code"}
        </button>
        <button type="button" onClick={() => onResend("call")} disabled={resendIn > 0 || sendingCode} className={linkCls}>
          Recevoir un appel à la place
        </button>
        <button type="button" onClick={onEditPhone} className={linkCls}>
          Modifier mon numéro
        </button>
      </div>
      <p className="mt-3 text-[11px] text-slate-500 text-center">Le code expire dans 10 minutes.</p>
    </div>
  );
}

function Spinner() {
  return (
    <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none">
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path
        d="M22 12a10 10 0 0 1-10 10"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
      />
    </svg>
  );
}

interface FieldProps {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: string;
  required?: boolean;
  autoComplete?: string;
  helper?: string;
}

function Field({ label, value, onChange, placeholder, type = "text", required, autoComplete, helper }: FieldProps) {
  return (
    <div>
      <label className="block">
        <span className="text-[11px] uppercase tracking-wider text-slate-500 mb-1.5 block">
          {label} {required && <span className="text-[var(--color-gold)]">*</span>}
        </span>
        <input
          type={type}
          autoComplete={autoComplete}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          className="
            w-full glass-card rounded-xl px-4 py-3
            text-[var(--color-brand-100)] placeholder:text-slate-400/60
            focus-within:border-[var(--color-brand-400)]/60
            transition-colors
            text-base
          "
        />
      </label>
      {helper && <p className="text-[11px] text-slate-500 mt-1.5">{helper}</p>}
    </div>
  );
}
