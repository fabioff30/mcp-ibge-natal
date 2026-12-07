// Verification harness. Run AFTER `npm run build`.
//   1. unit checks on build/lib.js (no server, no network)
//   2. integration checks over stdio against the local CSV tools (no network)
//   3. live checks against the IBGE API (skipped with a warning when offline)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let failures = 0;
function check(cond, msg) {
  if (cond) {
    console.log("PASS:", msg);
  } else {
    failures++;
    console.error("FAIL:", msg);
  }
}

// ---------------------------------------------------------------- 1. unit
const lib = await import("../build/lib.js").catch(() => null);
check(lib !== null, "build/lib.js exists");
if (lib) {
  const { parseIbgeValue, requireIbgeValue, resolveBairro } = lib;

  check(parseIbgeValue("751300") === 751300, "parseIbgeValue reads a plain number");
  check(parseIbgeValue("93.36") === 93.36, "parseIbgeValue reads a decimal");
  check(parseIbgeValue("-") === 0, "parseIbgeValue treats '-' (IBGE: zero absoluto) as 0");
  check(parseIbgeValue("...") === null, "parseIbgeValue treats '...' (não disponível) as missing");
  check(parseIbgeValue("X") === null, "parseIbgeValue treats 'X' (dado omitido) as missing");
  check(parseIbgeValue(undefined) === null, "parseIbgeValue treats undefined as missing");
  check(parseIbgeValue("") === null, "parseIbgeValue treats empty string as missing");

  let threw = false;
  try {
    requireIbgeValue("...", "PIB");
  } catch (e) {
    threw = /PIB/.test(e.message);
  }
  check(threw, "requireIbgeValue throws (naming the indicator) instead of returning 0");
  check(requireIbgeValue("42", "x") === 42, "requireIbgeValue returns the number when present");

  const sample = [
    { codigo_bairro: "1", bairro: "Lagoa Azul" },
    { codigo_bairro: "2", bairro: "Lagoa Nova" },
    { codigo_bairro: "3", bairro: "Petrópolis" },
    { codigo_bairro: "4", bairro: "Cidade" },
    { codigo_bairro: "5", bairro: "Cidade Nova" },
  ];
  const r = (q) => resolveBairro(sample, q);
  check(r("3").status === "found" && r("3").bairro.bairro === "Petrópolis", "resolveBairro matches by code");
  check(r("PETROPOLIS").status === "found", "resolveBairro ignores accents and case");
  check(r("  petró ").status === "found", "resolveBairro accepts a unique partial name");
  check(
    r("lagoa").status === "ambiguous" && r("lagoa").candidates.length === 2,
    "resolveBairro reports ambiguity instead of picking the first match",
  );
  check(
    r("cidade").status === "found" && r("cidade").bairro.codigo_bairro === "4",
    "resolveBairro prefers an exact name over partial matches",
  );
  check(r("").status === "not_found", "resolveBairro rejects an empty query");
  check(r("xyz").status === "not_found", "resolveBairro reports unknown names");
  check(r(undefined).status === "not_found", "resolveBairro rejects a missing query");
}

// --------------------------------------------------------- 2. integration
const transport = new StdioClientTransport({ command: "node", args: ["build/index.js"], stderr: "ignore" });
const client = new Client({ name: "verify", version: "1.0.0" }, { capabilities: {} });
await client.connect(transport);

async function call(name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  return { text: res.content[0].text, isError: res.isError === true };
}

const { tools } = await client.listTools();
check(tools.length === 16, `expected 16 tools, got ${tools.length}`);
check(tools.some((t) => t.name === "get_literacy_rate"), "get_literacy_rate present");
check(tools.some((t) => t.name === "get_neighborhood_income"), "get_neighborhood_income present");
check(tools.some((t) => t.name === "rank_neighborhoods_by_income"), "rank_neighborhoods_by_income present");
check(
  !tools.some((t) => /Aboli|Aeroporto/.test(JSON.stringify(t))),
  "tool descriptions do not cite bairros that are not in Natal",
);

const list = await call("list_neighborhoods");
check(list.text.includes("36 bairros"), "list_neighborhoods mentions 36 bairros");
check(list.text.includes("Pajuçara"), "list_neighborhoods includes a known bairro");
check(/[Rr]enda/.test(list.text), "list_neighborhoods includes an income column");

const byCode = await call("get_neighborhood_demographics", { query: "2408102034" });
check(byCode.text.includes("Pajuçara"), "demographics resolves bairro by code");

const inc = await call("get_neighborhood_income", { query: "Tirol" });
check(inc.text.includes("12.251"), "income for Tirol shows R$ 12.251 (médio)");

const rank = await call("rank_neighborhoods_by_income", { order: "top", limit: 3 });
check(rank.text.includes("Tirol"), "income ranking top includes Tirol");
check((rank.text.match(/^\| \dº /gm) || []).length === 3, "income ranking honours limit=3");

// --- bairro lookup is unambiguous, consistent across tools, accent-insensitive
for (const tool of ["get_neighborhood_demographics", "get_neighborhood_sanitation", "get_neighborhood_income"]) {
  const amb = await call(tool, { query: "lagoa" });
  check(
    amb.isError && ["Lagoa Azul", "Lagoa Nova", "Lagoa Seca"].every((n) => amb.text.includes(n)),
    `${tool}: 'lagoa' is reported as ambiguous with the 3 candidates`,
  );
  const empty = await call(tool, { query: "" });
  check(empty.isError && !empty.text.includes("Perfil"), `${tool}: empty query is an error, not the first bairro`);
  const missing = await call(tool, {});
  check(
    missing.isError && missing.text.includes("query") && !missing.text.includes("toLowerCase"),
    `${tool}: missing 'query' gives a clear error`,
  );
  const unknown = await call(tool, { query: "Xyz" });
  check(
    unknown.isError && !/Aboli|Aeroporto/.test(unknown.text) && unknown.text.includes("Ponta Negra"),
    `${tool}: unknown bairro is an error that suggests real Natal bairros`,
  );
}
const noAccent = await call("get_neighborhood_demographics", { query: "petropolis" });
check(!noAccent.isError && noAccent.text.includes("Petrópolis"), "demographics finds 'petropolis' without accent");
const noAccent2 = await call("get_neighborhood_income", { query: "GUARAPES" });
check(!noAccent2.isError && noAccent2.text.includes("Guarapés"), "income finds 'GUARAPES' without accent");

// --- compare_neighborhoods validates its input
const cmpStr = await call("compare_neighborhoods", { bairros: "Tirol" });
check(cmpStr.isError && !cmpStr.text.includes("Potengi"), "compare: a string instead of a list is rejected");
const cmpPartial = await call("compare_neighborhoods", { bairros: ["Tirol", "Xyz", "Guarapes"] });
check(
  !cmpPartial.isError && cmpPartial.text.includes("| Tirol | Guarapés |") && cmpPartial.text.includes("Xyz"),
  "compare: compares the bairros found and names the one it could not find",
);
const cmpAmb = await call("compare_neighborhoods", { bairros: ["nova", "Tirol", "Alecrim"] });
check(
  cmpAmb.text.includes("| Tirol | Alecrim |") && cmpAmb.text.includes("Cidade Nova") && !cmpAmb.text.includes("| Lagoa Nova |"),
  "compare: an ambiguous name is reported, not silently resolved",
);
const cmpDup = await call("compare_neighborhoods", { bairros: ["Tirol", "tirol"] });
check(cmpDup.isError, "compare: the same bairro twice is not a comparison");

// --- rank_neighborhoods_by_income validates its input
const rankBad = await call("rank_neighborhoods_by_income", { limit: "abc" });
check(rankBad.isError && rankBad.text.includes("limit"), "rank: non-numeric limit is an error, not an empty table");
const rankOrder = await call("rank_neighborhoods_by_income", { order: "sideways" });
check(rankOrder.isError && rankOrder.text.includes("order"), "rank: unknown order is an error");

// ----------------------------------------------------------------- 3. live
const online = await fetch("https://servicodados.ibge.gov.br/api/v3/agregados/9514/periodos", {
  signal: AbortSignal.timeout(15000),
}).then((r) => r.ok, () => false);

if (!online) {
  console.warn("WARN: IBGE API unreachable — live checks skipped.");
} else {
  const pop = await call("get_total_population");
  check(pop.text.includes("751.300"), "live: population matches 751.300");

  const san = await call("get_city_sanitation");
  const pcts = san.text
    .split("\n")
    .filter((l) => l.startsWith("| ") && !l.includes("**") && !l.includes("---") && !l.includes("Tipo de"))
    .map((l) => Number(l.split("|").at(-2).replace("%", "").replace(",", ".").trim()));
  const sum = pcts.reduce((a, b) => a + b, 0);
  check(Math.abs(sum - 100) < 0.2, `live: sanitation rows add up to 100% (got ${sum.toFixed(2)}%)`);
  check(/45[.,]29%/.test(san.text), "live: adequate sanitation is still 45,29%");

  const pib = await call("get_gdp_pib");
  const pibYear = Number(pib.text.match(/\((\d{4})\)/)?.[1]);
  check(pibYear >= 2023, `live: PIB reports the latest year available (got ${pibYear})`);
  const cmpPib = await call("compare_gdp_neighbors");
  check(
    cmpPib.text.includes(`PIB ${pibYear}`) && cmpPib.text.includes("Referência"),
    "live: PIB comparison uses the same latest year and marks Natal as reference",
  );

  const hist = await call("get_population_history");
  check(
    hist.text.includes("Censo 2010") && hist.text.includes("Censo 2022"),
    "live: population history explains the 2021→2024 break in the series",
  );
}

await client.close();
if (failures > 0) {
  console.error(`\n${failures} verification check(s) FAILED.`);
  process.exit(1);
}
console.log("\nAll verification checks passed.");
