"use client";

import { motion, useReducedMotion } from "framer-motion";

/** Two broken rings around the Orb. They turn faster while JARVIS is working. */
export function OrbRings({ busy }: { busy: boolean }) {
  const reduced = useReducedMotion();
  const spin = (seconds: number, direction: 1 | -1) =>
    reduced
      ? {}
      : {
          animate: { rotate: 360 * direction },
          transition: { duration: busy ? seconds / 8 : seconds, ease: "linear" as const, repeat: Infinity },
        };

  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0">
      <motion.svg {...spin(60, 1)} key={`outer-${busy}`} viewBox="0 0 100 100" className="absolute inset-0 h-full w-full">
        <circle cx="50" cy="50" r="49" fill="none" stroke="#e8b56a" strokeOpacity="0.35" strokeWidth="0.35" strokeDasharray="70 34 30 40" />
      </motion.svg>
      <motion.svg {...spin(90, -1)} key={`inner-${busy}`} viewBox="0 0 100 100" className="absolute inset-0 h-full w-full">
        <circle cx="50" cy="50" r="44" fill="none" stroke="#e8b56a" strokeOpacity="0.18" strokeWidth="0.3" strokeDasharray="120 50 10 30" />
      </motion.svg>
    </div>
  );
}
