/** Arm's own cores by part number, as the kernel reports them on 64-bit ARM where /proc/cpuinfo carries no name. */
const ARM_PARTS: Record<number, string> = {
	0xb76: "ARM1176",
	0xc07: "Cortex-A7",
	0xc08: "Cortex-A8",
	0xc09: "Cortex-A9",
	0xc0d: "Cortex-A17",
	0xc0f: "Cortex-A15",
	0xd03: "Cortex-A53",
	0xd04: "Cortex-A35",
	0xd05: "Cortex-A55",
	0xd06: "Cortex-A65",
	0xd07: "Cortex-A57",
	0xd08: "Cortex-A72",
	0xd09: "Cortex-A73",
	0xd0a: "Cortex-A75",
	0xd0b: "Cortex-A76",
	0xd0c: "Neoverse-N1",
	0xd0d: "Cortex-A77",
	0xd0e: "Cortex-A76AE",
	0xd40: "Neoverse-V1",
	0xd41: "Cortex-A78",
	0xd42: "Cortex-A78AE",
	0xd43: "Cortex-A65AE",
	0xd44: "Cortex-X1",
	0xd46: "Cortex-A510",
	0xd47: "Cortex-A710",
	0xd48: "Cortex-X2",
	0xd49: "Neoverse-N2",
	0xd4a: "Neoverse-E1",
	0xd4b: "Cortex-A78C",
	0xd4c: "Cortex-X1C",
	0xd4d: "Cortex-A715",
	0xd4e: "Cortex-X3",
	0xd4f: "Neoverse-V2",
	0xd80: "Cortex-A520",
	0xd81: "Cortex-A720",
	0xd82: "Cortex-X4",
	0xd84: "Neoverse-V3",
	0xd85: "Cortex-X925",
	0xd87: "Cortex-A725",
	0xd8e: "Neoverse-N3",
};

const ARM_IMPLEMENTER = 0x41;

/** The line that names the processor: x86 and 32-bit ARM, LoongArch, MIPS, POWER, then RISC-V. */
const NAME_KEYS = ["model name", "Model Name", "cpu model", "cpu", "uarch"];

function unique(values: string[]): string[] {
	return [...new Set(values)];
}

/**
 * The processor model from /proc/cpuinfo, as the kernel words it, or null when the file names none.
 * A host with two kinds of cores, such as big and little ARM cores, lists both.
 */
export function parseCpuModel(cpuinfo: string): string | null {
	const fields = new Map<string, string[]>();
	for (const line of cpuinfo.split("\n")) {
		const at = line.indexOf(":");
		if (at < 0) continue;
		const key = line.slice(0, at).trim();
		const value = line.slice(at + 1).trim();
		if (!key || !value) continue;
		const list = fields.get(key) ?? [];
		list.push(value);
		fields.set(key, list);
	}
	const implementers = fields.get("CPU implementer") ?? [];
	const cores = (fields.get("CPU part") ?? []).map((part, i) => (Number(implementers[i]) === ARM_IMPLEMENTER ? ARM_PARTS[Number(part)] : undefined));
	if (cores.length > 0 && cores.every((c) => c !== undefined)) return unique(cores as string[]).join(" and ");
	for (const key of NAME_KEYS) {
		const names = fields.get(key);
		if (names) return unique(names).join(" and ").slice(0, 200);
	}
	return null;
}

/**
 * A processor model the way a person would say it: without trademark marks, the clock speed,
 * the core count and the graphics it ships with, all of which are shown elsewhere or say nothing.
 * "Intel(R) Core(TM) i7-10700K CPU @ 3.80GHz" becomes "Intel Core i7-10700K".
 */
export function cpuName(model: string): string {
	let name = model
		.replace(/\((R|TM|C)\)/gi, " ")
		.replace(/\s+@\s*[\d.]+\s*[GM]Hz\b/gi, "")
		.replace(/\s+(with|w\/)\s+Radeon\b.*$/i, "")
		.replace(/\s+\d+-Core Processor\b/gi, "")
		.replace(/\s+Processor$/, "")
		.replace(/^\d+(st|nd|rd|th) Gen\s+/i, "")
		.replace(/\s+/g, " ")
		.trim();
	if (/^Intel\b/.test(name)) name = name.replace(/\s+CPU\b/, "").replace(/\s+/g, " ");
	return name || model.trim();
}

/** Chips that measure the processor, the most telling first: Intel, AMD, then the thermal zones of ARM boards and x86. */
const CPU_CHIPS = [/^coretemp$/, /^k10temp$/, /^zenpower$/, /^cpu[-_]?thermal$/i, /^soc[-_]?thermal$/i, /^x86_pkg_temp$/, /^cpu/i];
/** Whether a hwmon chip or a thermal zone of this name measures the processor. */
export function isCpuChip(name: string): boolean {
	return CPU_CHIPS.some((chip) => chip.test(name));
}

/** The sensor of such a chip that stands for the whole processor: the package on Intel, the die on AMD. */
const WHOLE = [/^Package id/, /^Tdie$/, /^Tctl$/];

/**
 * The processor temperature among a host's sensors, or null when none measures it, as on most virtual machines.
 * A host with two processors gives the hotter one.
 */
export function cpuTemperature(temps: readonly { chip: string; label: string; celsius: number }[] | null | undefined): number | null {
	if (!temps) return null;
	for (const chip of CPU_CHIPS) {
		const sensors = temps.filter((t) => chip.test(t.chip) && Number.isFinite(t.celsius));
		if (sensors.length === 0) continue;
		for (const label of WHOLE) {
			const whole = sensors.filter((t) => label.test(t.label));
			if (whole.length > 0) return Math.max(...whole.map((t) => t.celsius));
		}
		return Math.max(...sensors.map((t) => t.celsius));
	}
	return null;
}
