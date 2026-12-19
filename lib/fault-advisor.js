/**
 * Fault advisor: turns SPN/FMI into plain-language diagnosis + actionable steps.
 * Works fully offline via a local expert knowledge base.
 * Optionally enriches with an OpenAI-compatible API if OPENAI_API_KEY is set.
 */

import { fmiDescription, spnDescription } from './dm1.js';

const SEVERITY = {
  critical: { level: 'critical', label: 'Stop / critical', rank: 3 },
  high: { level: 'high', label: 'High priority', rank: 2 },
  medium: { level: 'medium', label: 'Medium', rank: 1 },
  low: { level: 'low', label: 'Monitor', rank: 0 },
};

/** Component-level guidance keyed by SPN */
const SPN_GUIDE = {
  91: {
    title: 'Accelerator pedal / throttle position',
    checks: [
      'Inspect throttle position sensor connector for corrosion or loose pins',
      'Check throttle linkage/cable free movement (mechanical binding)',
      'Verify 5V reference and sensor ground at the TPS connector',
      'Wiggle-test harness while watching live data for dropouts',
    ],
  },
  94: {
    title: 'Fuel delivery pressure',
    checks: [
      'Check primary fuel filter restriction / replace if due',
      'Inspect for air intrusion on suction side (cracked lines, loose fittings)',
      'Verify lift pump operation and fuel supply volume',
      'Look for collapsed supply hose under vacuum',
    ],
  },
  97: {
    title: 'Water in fuel',
    checks: [
      'Drain water separator immediately',
      'Replace fuel filters after draining',
      'Sample fuel for contamination; polish or replace bad fuel if needed',
      'Inspect filler cap/seal and tank vent for water ingress path',
    ],
  },
  100: {
    title: 'Engine oil pressure',
    checks: [
      'Verify oil level and correct viscosity for operating temperature',
      'Inspect oil pressure sensor and connector',
      'Listen for unusual bottom-end noise before continued operation',
      'If pressure is truly low: do not run hard — investigate pump/bearings/filter bypass',
    ],
    severityHint: 'critical',
  },
  102: {
    title: 'Boost / intake manifold pressure',
    checks: [
      'Inspect charge-air cooler hoses and clamps for leaks',
      'Check turbo actuator/wastegate movement',
      'Inspect MAP sensor tubing and connector',
      'Look for exhaust leaks before the turbo',
    ],
  },
  105: {
    title: 'Intake manifold temperature',
    checks: [
      'Inspect IAT/MAP combo sensor and wiring',
      'Check for restricted sea water / aftercooler flow (marine)',
      'Verify raw-water pump impeller condition',
      'Confirm engine room ventilation is adequate',
    ],
  },
  110: {
    title: 'Engine coolant temperature',
    checks: [
      'Check coolant level in expansion tank when cold',
      'Inspect thermostat operation and housing for leaks',
      'Verify raw-water intake seacock open, strainer clean, impeller good',
      'Check ECT sensor connector and harness chafing',
      'Confirm seawater discharge flow is strong at exhaust',
    ],
  },
  111: {
    title: 'Coolant level',
    checks: [
      'Top up coolant with correct mix when engine is cold',
      'Pressure-test cooling system for external leaks',
      'Inspect heat exchanger / aftercooler for internal leaks',
      'Check level sensor float/probe operation if equipped',
    ],
    severityHint: 'high',
  },
  157: {
    title: 'Fuel rail / metering pressure',
    checks: [
      'Check fuel supply filters and air in fuel',
      'Inspect high-pressure pump supply',
      'Look for injector return flow excess (if test gear available)',
      'Do not crank excessively if rail will not build pressure',
    ],
  },
  164: {
    title: 'Injection control pressure',
    checks: [
      'Verify engine oil level (ICP systems are oil-pressure dependent on some platforms)',
      'Inspect ICP sensor and IPR/control valve wiring',
      'Check for oil aeration or incorrect oil viscosity',
    ],
  },
  174: {
    title: 'Fuel temperature',
    checks: [
      'Inspect fuel temp sensor and connector',
      'Check for restricted fuel cooler flow if equipped',
      'Ensure tank venting is not blocked (hot fuel expansion)',
    ],
  },
  175: {
    title: 'Engine oil temperature',
    checks: [
      'Verify oil level and cooler seawater/path flow',
      'Inspect oil temp sensor wiring',
      'Check for overloading / prolonged high-load operation',
    ],
  },
  190: {
    title: 'Engine speed signal',
    checks: [
      'Inspect crank/cam speed sensor air gap and connector',
      'Check tone wheel/reluctor for damage or debris',
      'Repair chafed sensor harness near hot/moving parts',
      'Verify sensor shield/ground integrity',
    ],
    severityHint: 'high',
  },
  627: {
    title: 'ECM power supply',
    checks: [
      'Measure battery voltage at ECM power pins under crank and run',
      'Inspect main battery connections and engine ground studs',
      'Check ECM fuses/breakers and ignition-switched supply',
      'Look for voltage drop on power and ground cables',
    ],
    severityHint: 'high',
  },
  629: {
    title: 'Controller / ECM internal',
    checks: [
      'Verify stable clean power and grounds first (most “ECM” codes are power/noise)',
      'Inspect ECM connector for moisture, bent pins, fretting',
      'Check for water intrusion in electronics box',
      'If power/grounds are perfect and code persists, dealer-level ECM diagnostics may be required',
    ],
  },
  636: {
    title: 'Engine position sensor',
    checks: [
      'Inspect position sensor mounting and connector',
      'Check reluctor/tone ring condition',
      'Repair damaged wiring; keep away from alternator/starter cables',
    ],
  },
  639: {
    title: 'J1939 network',
    checks: [
      'Check CAN-H/CAN-L termination (~60Ω across with power off, two 120Ω terminators)',
      'Inspect backbone connectors for corrosion (especially Deutsch plugs)',
      'Unplug non-critical devices one at a time to find a babbling node',
      'Look for chafed CAN wiring near engines/stringers',
    ],
  },
  651: { title: 'Injector cylinder 1', checks: injectorChecks(1) },
  652: { title: 'Injector cylinder 2', checks: injectorChecks(2) },
  653: { title: 'Injector cylinder 3', checks: injectorChecks(3) },
  654: { title: 'Injector cylinder 4', checks: injectorChecks(4) },
  655: { title: 'Injector cylinder 5', checks: injectorChecks(5) },
  656: { title: 'Injector cylinder 6', checks: injectorChecks(6) },
  1569: {
    title: 'Engine protection torque derate',
    checks: [
      'This is usually a consequence code — fix the primary over-temp/pressure/level fault first',
      'Review other active SPNs for the root cause (coolant, oil, boost, etc.)',
      'Reduce load until root fault is cleared',
    ],
    severityHint: 'high',
  },
};

function injectorChecks(cyl) {
  return [
    `Inspect injector #${cyl} electrical connector and harness`,
    'Check for fuel in connector / dielectric grease contamination',
    'Verify common power/ground feed to injector bank',
    'If wiring is good, perform cylinder contribution / return-flow tests with proper tools',
  ];
}

/** FMI-oriented electrical/mechanical action templates */
const FMI_GUIDE = {
  0: {
    summary: 'Reading is higher than expected while still plausible.',
    steps: [
      'Compare sensor reading to a known-good gauge or infrared/mechanical reference',
      'Inspect for conditions that truly drive the value high (overheat, overpressure, etc.)',
      'If value is false-high, check sensor bias, short toward 5V, or wrong sensor calibration',
    ],
  },
  1: {
    summary: 'Reading is lower than expected while still plausible.',
    steps: [
      'Verify the physical system can actually produce a low reading (empty, cold, low pressure)',
      'Inspect for vacuum leaks / open sensors that pull signal low',
      'Cross-check with an independent measurement',
    ],
  },
  2: {
    summary: 'Signal is intermittent or inconsistent.',
    steps: [
      'Wiggle-test connector and harness while monitoring the fault',
      'Inspect pins for fretting corrosion or moisture',
      'Check shield/ground and routing near EMI sources (alternator, starter)',
    ],
  },
  3: {
    summary: 'Voltage is high — often open ground, short to power, or failed sensor.',
    steps: [
      'Unplug sensor: observe whether voltage goes to reference or stays stuck',
      'Check sensor ground continuity to ECM ground',
      'Inspect harness for short to 5V/12V',
      'Substitute known-good sensor only after wiring checks',
    ],
  },
  4: {
    summary: 'Voltage is low — often short to ground or failed sensor.',
    steps: [
      'Unplug sensor and see if circuit voltage rises toward reference',
      'Check for chafed wire shorted to ground/engine block',
      'Verify 5V reference is present with sensor disconnected',
      'Replace sensor if supply/ground are healthy and signal stays low when connected',
    ],
  },
  5: {
    summary: 'Current low / open circuit — broken wire, open coil, or unplugged device.',
    steps: [
      'Check connector fully seated and locked',
      'Measure resistance of actuator/sensor coil vs spec',
      'Ohm wiring end-to-end for opens',
      'Inspect for green corrosion in marine connectors',
    ],
  },
  6: {
    summary: 'Current high — shorted winding or short to ground.',
    steps: [
      'Disconnect load and re-check if driver still faults',
      'Measure resistance to ground on control wire',
      'Inspect actuator for internal short; replace if out of spec',
    ],
  },
  7: {
    summary: 'Mechanical system not responding as commanded.',
    steps: [
      'Verify the actuator can move freely by hand where safe/possible',
      'Check for seized valves, stuck turbo vanes, binding linkage',
      'Confirm oil/air/fuel supply needed for the actuator',
    ],
  },
  9: {
    summary: 'Message or update rate abnormal — often network/sensor dropout.',
    steps: [
      'Check related sensor power and bus connectivity',
      'Inspect J1939 backbone if multiple modules drop offline',
      'Look for intermittent connector issues',
    ],
  },
  11: {
    summary: 'Fault detected but root cause not identified by ECM.',
    steps: [
      'Review companion codes that fired at the same time',
      'Check power, grounds, and recent maintenance that disturbed harnesses',
      'Capture freeze conditions (hot/cold, load, sea state) for pattern',
    ],
  },
  12: {
    summary: 'Bad intelligent device — module reports internal failure.',
    steps: [
      'Rule out power/ground/network first',
      'Inspect module for water intrusion',
      'If supplies are clean and code is persistent, module replacement/programming may be required',
    ],
  },
  31: {
    summary: 'Condition exists (status/condition code rather than pure electrical).',
    steps: [
      'Treat as a system condition flag — identify what condition the SPN represents',
      'Correct the underlying process value (temp, pressure, level, derate, etc.)',
      'Clear only after the condition is truly resolved and verified',
    ],
  },
};

function severityFor(spn, fmi, lamps = {}) {
  if (lamps.redStop === 'on') return SEVERITY.critical;
  const guide = SPN_GUIDE[spn];
  if (guide?.severityHint && SEVERITY[guide.severityHint]) {
    return SEVERITY[guide.severityHint];
  }
  if ([100, 111, 190, 627, 1569].includes(spn)) return SEVERITY.high;
  if ([3, 4, 5, 6, 12].includes(fmi)) return SEVERITY.high;
  if (lamps.amberWarning === 'on' || lamps.mil === 'on') return SEVERITY.medium;
  return SEVERITY.medium;
}

function buildLocalAdvice(fault, lamps = {}) {
  const spn = fault.spn;
  const fmi = fault.fmi;
  const spnGuide = SPN_GUIDE[spn];
  const fmiGuide = FMI_GUIDE[fmi] || {
    summary: fmiDescription(fmi),
    steps: [
      'Record SPN/FMI and occurrence count',
      'Inspect the related sensor/actuator connector and wiring',
      'Cross-check with Cummins QSC service literature for this SPN',
    ],
  };

  const component =
    spnGuide?.title || spnDescription(spn) || `Suspect parameter ${spn}`;
  const severity = severityFor(spn, fmi, lamps);

  const summary = [
    `${component} reports FMI ${fmi}: ${fmiGuide.summary}`,
    fault.occurrenceCount != null
      ? `Occurrence count ${fault.occurrenceCount} (how many times ECM has seen this).`
      : null,
  ]
    .filter(Boolean)
    .join(' ');

  const steps = [];
  // Safety first
  if (severity.level === 'critical') {
    steps.push(
      'Reduce load / return to safe operation. Do not ignore a red-stop condition.'
    );
  }
  steps.push(...(spnGuide?.checks || [`Identify component for SPN ${spn} in service docs`]));
  steps.push(...fmiGuide.steps);

  // Deduplicate while preserving order
  const seen = new Set();
  const uniqueSteps = steps.filter((s) => {
    const k = s.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const likelyCauses = [];
  if ([3, 4, 5].includes(fmi)) likelyCauses.push('Wiring open/short or poor marine connector integrity');
  if ([0, 1, 2].includes(fmi)) likelyCauses.push('Sensor drift, intermittent harness, or real out-of-range condition');
  if (spnGuide) likelyCauses.push(`${component} system fault or related support system`);
  if (spn === 110 || spn === 111) likelyCauses.push('Raw-water cooling path (impeller, strainer, seacock) on marine installs');
  if (!likelyCauses.length) likelyCauses.push('Component fault, wiring, or related subsystem');

  return {
    spn,
    fmi,
    occurrenceCount: fault.occurrenceCount ?? null,
    component,
    severity: severity.level,
    severityLabel: severity.label,
    summary,
    likelyCauses,
    steps: uniqueSteps,
    fmiText: fmiDescription(fmi),
    spnText: spnDescription(spn),
    source: 'local-expert',
  };
}

async function maybeEnrichWithLlm(adviceList, context = {}) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || !adviceList.length) {
    return adviceList.map((a) => ({ ...a, aiEnriched: false }));
  }

  const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';

  const payload = {
    model,
    temperature: 0.2,
    messages: [
      {
        role: 'system',
        content:
          'You are a marine diesel technician specializing in Cummins QSC/J1939. ' +
          'Given SPN/FMI faults, return concise actionable repair steps. ' +
          'Respond ONLY with JSON array matching input order, each object: ' +
          '{"spn":number,"fmi":number,"summary":string,"likelyCauses":string[],"steps":string[]}. ' +
          'No markdown. Emphasize safety. Do not invent dealer-only procedures.',
      },
      {
        role: 'user',
        content: JSON.stringify({
          engine: context.engine || 'Cummins QSC marine',
          lamps: context.lamps || {},
          faults: adviceList.map((a) => ({
            spn: a.spn,
            fmi: a.fmi,
            occurrenceCount: a.occurrenceCount,
            component: a.component,
            localSummary: a.summary,
            localSteps: a.steps,
          })),
        }),
      },
    ],
  };

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      throw new Error(`LLM HTTP ${res.status}`);
    }
    const data = await res.json();
    const text = data.choices?.[0]?.message?.content || '';
    const jsonText = text.trim().replace(/^```json\s*/i, '').replace(/```$/i, '');
    const arr = JSON.parse(jsonText);
    if (!Array.isArray(arr)) throw new Error('LLM response not array');

    return adviceList.map((local, i) => {
      const remote = arr.find((x) => x.spn === local.spn && x.fmi === local.fmi) || arr[i];
      if (!remote) return { ...local, aiEnriched: false };
      return {
        ...local,
        summary: remote.summary || local.summary,
        likelyCauses:
          Array.isArray(remote.likelyCauses) && remote.likelyCauses.length
            ? remote.likelyCauses
            : local.likelyCauses,
        steps:
          Array.isArray(remote.steps) && remote.steps.length ? remote.steps : local.steps,
        source: 'local+llm',
        aiEnriched: true,
      };
    });
  } catch (err) {
    return adviceList.map((a) => ({
      ...a,
      aiEnriched: false,
      aiError: err.message,
    }));
  }
}

/**
 * Build actionable advice for a DM1 snapshot.
 */
export async function adviseFaults({ faults = [], lamps = {}, engine = 'Cummins QSC marine' } = {}) {
  if (!faults.length) {
    return {
      generatedAt: new Date().toISOString(),
      overall: {
        severity: 'low',
        headline: 'No active faults in the current DM1 snapshot',
        summary:
          'DM1 shows no active SPN/FMI entries. If a dash lamp remains on, confirm you are on the correct engine network and protocol (250k vs 500k).',
        steps: [
          'Verify ignition/ECM is awake and adapter is on the engine diagnostic port',
          'Re-scan for 20–30 seconds',
          'If lamp persists with empty DM1, check display gateway vs engine bus wiring',
        ],
      },
      items: [],
      llmEnabled: Boolean(process.env.OPENAI_API_KEY),
    };
  }

  const localItems = faults.map((f) => buildLocalAdvice(f, lamps));
  const items = await maybeEnrichWithLlm(localItems, { lamps, engine });

  const worst = items.reduce(
    (acc, it) => {
      const rank = SEVERITY[it.severity]?.rank ?? 0;
      return rank > acc.rank ? { rank, severity: it.severity } : acc;
    },
    { rank: -1, severity: 'low' }
  );

  const headline =
    items.length === 1
      ? `1 active fault: ${items[0].component}`
      : `${items.length} active faults — address highest severity first`;

  const plan = [];
  plan.push('Work highest-severity codes first; consequence/derate codes often clear after root cause is fixed.');
  for (const it of [...items].sort(
    (a, b) => (SEVERITY[b.severity]?.rank ?? 0) - (SEVERITY[a.severity]?.rank ?? 0)
  )) {
    plan.push(`SPN ${it.spn} FMI ${it.fmi}: ${it.steps[0]}`);
  }
  plan.push('After repairs: clear conditions, re-scan DM1, confirm lamps off under load if safe.');

  return {
    generatedAt: new Date().toISOString(),
    overall: {
      severity: worst.severity,
      headline,
      summary: items.map((i) => `SPN ${i.spn}/${i.fmi}: ${i.summary}`).join(' '),
      steps: plan,
    },
    items,
    llmEnabled: Boolean(process.env.OPENAI_API_KEY),
  };
}

export function connectivityAdvice(issue) {
  const map = {
    'no-ports': {
      title: 'No Bluetooth serial ports found',
      steps: [
        'Power the OBD dongle (vehicle OBD port or J1939 adapter with power)',
        'Pair the dongle in Windows Bluetooth settings',
        'Confirm an outgoing “Standard Serial over Bluetooth link” COM port exists',
        'Close other apps that might hold the COM port',
      ],
    },
    'open-failed': {
      title: 'Could not open COM port',
      steps: [
        'Power the OBD dongle and confirm its LED is on',
        'In Windows Bluetooth, ensure the dongle is paired/connected (outgoing COM with VID/PID)',
        'Close other apps that may hold the port (Torq, OBD apps, PuTTY, other scantools)',
        'If Windows says the COM device is unavailable: toggle Bluetooth off/on, then re-pair',
        'Prefer the outgoing Bluetooth COM (e.g. COM4) — skip local/incoming placeholders',
      ],
    },
    'no-elm': {
      title: 'Port opened but ELM did not respond',
      steps: [
        'Confirm dongle LED is on',
        'Use the outgoing Bluetooth COM port (not the local placeholder)',
        'Retry common bauds: 38400, 115200, 9600',
        'Re-pair Bluetooth if link is stale',
      ],
    },
    'no-j1939': {
      title: 'ELM responded but J1939 protocol was rejected',
      steps: [
        'This firmware may lack J1939 — try the other dongle',
        'If both fail, use a known-good adapter (OBDLink MX+ or USB-CAN)',
      ],
    },
    'no-bus': {
      title: 'Connected to ELM but no CAN/J1939 bus traffic',
      steps: [
        'Seat the 9-pin Deutsch adapter fully on the engine diagnostic port',
        'Turn ignition ON so the ECM is awake',
        'Try the other CAN speed (250k protocol A vs 500k protocol B)',
        'Inspect adapter pinout: CAN-H/CAN-L must pass through',
      ],
    },
    'no-dm1': {
      title: 'Bus traffic seen but no DM1 fault messages yet',
      steps: [
        'Continue monitoring — DM1 is often 1 Hz only when faults/lamps are active',
        'Disable tight filters and rescan',
        'Confirm the warning is from this engine (port vs starboard network)',
        'Some ECMs suppress empty DM1; a lamp-only gateway message may not be DM1',
      ],
    },
    stalled: {
      title: 'Data stream stalled',
      steps: [
        'Self-heal will reset ELM and re-enter monitor mode',
        'If stalls repeat on Bluetooth, move the laptop closer / reduce BT interference',
        'On Wi-Fi, stay joined to the dongle network and keep the PC near the adapter',
        'Re-power dongle and reconnect',
      ],
    },
    'tcp-unreachable': {
      title: 'Wi-Fi ELM327 unreachable',
      steps: [
        'Join the dongle Wi-Fi network on this PC (often named OBDII, WiFi_OBD, V-LINK, or WIFI ELM327), not your home router',
        'Confirm the adapter is powered (vehicle port or 12 V) and its LED is on',
        'Try 192.168.0.10 port 35000, then 192.168.0.10 port 23',
        'Some clones use a different IP; check the adapter label or its setup page',
        'Turn off VPN software that might route 192.168.0.10 away from the dongle',
      ],
    },
    'tcp-no-elm': {
      title: 'TCP connected but ELM did not respond',
      steps: [
        'Confirm this is an ELM327 Wi-Fi adapter speaking raw TCP, not a phone-app-only BLE dongle',
        'Power-cycle the adapter and reconnect',
        'Try the other common port (35000 or 23) on 192.168.0.10',
        'Stay associated to the dongle Wi-Fi; some adapters drop the link if the PC roams',
      ],
    },
  };

  return (
    map[issue] || {
      title: 'Connectivity issue',
      steps: ['Retry auto-connect', 'Check power, pairing, and adapter seating'],
    }
  );
}
