import { afterAll, describe, expect, test } from "bun:test";
import { RuntimeClient } from "../src/agent/docker.ts";
import { cpuName, cpuTemperature, parseCpuModel } from "../src/shared/cpu.ts";
import { FakeProc } from "./fake-proc.ts";
import { FakeRuntime } from "./fake-runtime.ts";

const x86 = (model: string, count = 2) =>
	Array.from(
		{ length: count },
		(_, i) => `processor\t: ${i}\ncpu family\t: 6\nmodel\t\t: 158\nmodel name\t: ${model}\ncpu MHz\t\t: 3800.000\ncpu cores\t: 8\n`,
	).join("\n");
const arm = (parts: string[], implementer = "0x41") =>
	parts.map((part, i) => `processor\t: ${i}\nBogoMIPS\t: 108.00\nCPU implementer\t: ${implementer}\nCPU architecture: 8\nCPU part\t: ${part}\n`).join("\n");

describe("the processor model from /proc/cpuinfo", () => {
	test("is named once, however many threads repeat it", () => {
		expect(parseCpuModel(x86("Intel(R) Core(TM) i7-10700K CPU @ 3.80GHz", 16))).toBe("Intel(R) Core(TM) i7-10700K CPU @ 3.80GHz");
	});

	test("lists both models of a host with two different processors", () => {
		expect(parseCpuModel(`${x86("Intel(R) Xeon(R) Gold 6130 CPU @ 2.10GHz")}\n${x86("Intel(R) Xeon(R) Gold 6138 CPU @ 2.00GHz")}`)).toBe(
			"Intel(R) Xeon(R) Gold 6130 CPU @ 2.10GHz and Intel(R) Xeon(R) Gold 6138 CPU @ 2.00GHz",
		);
	});

	test("comes from the part number on 64-bit ARM, which names no model", () => {
		expect(parseCpuModel(arm(["0xd0b", "0xd0b", "0xd0b", "0xd0b"]))).toBe("Cortex-A76");
		expect(parseCpuModel(arm(["0xd05", "0xd05", "0xd0b", "0xd0b"]))).toBe("Cortex-A55 and Cortex-A76");
	});

	test("prefers the part number to the vague name of 32-bit ARM", () => {
		expect(parseCpuModel(`model name\t: ARMv7 Processor rev 5 (v7l)\nCPU implementer\t: 0x41\nCPU part\t: 0xc07\n`)).toBe("Cortex-A7");
	});

	test("is unknown for a part or a maker it has no name for", () => {
		expect(parseCpuModel(arm(["0xfff"]))).toBeNull();
		expect(parseCpuModel(arm(["0xd0b"], "0x51"))).toBeNull();
		expect(parseCpuModel("")).toBeNull();
		expect(parseCpuModel("processor\t: 0\ncpu family\t: 6\ncpu MHz\t\t: 2400.000\n")).toBeNull();
	});

	test("reads the names other architectures use", () => {
		expect(parseCpuModel("processor\t: 0\ncpu\t\t: POWER9, altivec supported\nclock\t\t: 3800.000000MHz\n")).toBe("POWER9, altivec supported");
		expect(parseCpuModel("processor\t: 0\nhart\t\t: 1\nisa\t\t: rv64imafdc\nuarch\t\t: sifive,u74-mc\n")).toBe("sifive,u74-mc");
		expect(parseCpuModel("system type\t\t: MT7621\ncpu model\t\t: MIPS 1004Kc V2.15\n")).toBe("MIPS 1004Kc V2.15");
	});
});

describe("the processor name shown to people", () => {
	test.each([
		["Intel(R) Core(TM) i7-10700K CPU @ 3.80GHz", "Intel Core i7-10700K"],
		["13th Gen Intel(R) Core(TM) i7-13700K", "Intel Core i7-13700K"],
		["Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz", "Intel Xeon E5-2680 v4"],
		["Intel(R) Celeron(R) CPU J4125 @ 2.00GHz", "Intel Celeron J4125"],
		["Intel(R) N100", "Intel N100"],
		["AMD Ryzen 7 5700G with Radeon Graphics", "AMD Ryzen 7 5700G"],
		["AMD Ryzen 9 7940HS w/ Radeon 780M Graphics", "AMD Ryzen 9 7940HS"],
		["AMD Ryzen 7 PRO 7840U w/ Radeon 780M Graphics", "AMD Ryzen 7 PRO 7840U"],
		["AMD Ryzen AI 9 HX 370 w/ Radeon 890M", "AMD Ryzen AI 9 HX 370"],
		["AMD EPYC 7543P 32-Core Processor", "AMD EPYC 7543P"],
		["AMD Athlon(tm) II X2 250 Processor", "AMD Athlon II X2 250"],
		["Cortex-A55 and Cortex-A76", "Cortex-A55 and Cortex-A76"],
	])("%s", (model, name) => {
		expect(cpuName(model)).toBe(name);
	});

	test("leaves the names of virtual processors as they are", () => {
		expect(cpuName("QEMU Virtual CPU version 2.5+")).toBe("QEMU Virtual CPU version 2.5+");
		expect(cpuName("Common KVM processor")).toBe("Common KVM processor");
		expect(cpuName("Intel Xeon Processor (Skylake, IBRS)")).toBe("Intel Xeon Processor (Skylake, IBRS)");
	});
});

describe("the processor temperature among a host's sensors", () => {
	const t = (chip: string, label: string, celsius: number) => ({ chip, label, celsius });

	test("is the package on Intel, the hotter one of two processors", () => {
		expect(
			cpuTemperature([t("nvme", "Composite", 71), t("coretemp", "Core 0", 66), t("coretemp", "Package id 0", 61), t("coretemp", "Package id 1", 64)]),
		).toBe(64);
	});

	test("is the die on AMD, which the control value can sit above", () => {
		expect(cpuTemperature([t("k10temp", "Tctl", 72), t("k10temp", "Tdie", 62), t("k10temp", "Tccd1", 80)])).toBe(62);
		expect(cpuTemperature([t("k10temp", "Tctl", 55)])).toBe(55);
	});

	test("is the hottest sensor of a chip that names no whole processor", () => {
		expect(cpuTemperature([t("coretemp", "Core 0", 50), t("coretemp", "Core 1", 53)])).toBe(53);
		expect(cpuTemperature([t("cpu_thermal", "temp1", 47.3)])).toBe(47.3);
		expect(cpuTemperature([t("cpu-thermal", "thermal_zone0", 44)])).toBe(44);
	});

	test("is unknown when only other parts are measured, or nothing is", () => {
		expect(cpuTemperature([t("nvme", "Composite", 40), t("acpitz", "temp1", 27.8), t("drivetemp", "temp1", 35)])).toBeNull();
		expect(cpuTemperature([])).toBeNull();
		expect(cpuTemperature(undefined)).toBeNull();
	});
});

describe("host facts", () => {
	const fake = new FakeRuntime();
	const proc = new FakeProc();
	afterAll(() => {
		fake.stop();
		proc.cleanup();
	});

	test("carry the processor model next to what the engine reports", async () => {
		proc.write("proc/cpuinfo", x86("AMD Ryzen 7 5700G with Radeon Graphics", 8));
		const facts = await new RuntimeClient(fake.socket).facts("0.1.0", proc.proc);
		expect(facts).toMatchObject({ cpus: 8, cpuModel: "AMD Ryzen 7 5700G with Radeon Graphics" });
	});

	test("leave the model out when the host names none", async () => {
		const facts = await new RuntimeClient(fake.socket).facts("0.1.0", `${proc.proc}/missing`);
		expect(facts.cpus).toBe(8);
		expect("cpuModel" in facts).toBe(false);
	});
});
