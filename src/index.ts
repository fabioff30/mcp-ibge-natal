#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import * as path from "path";
import { fileURLToPath } from "url";
import { parseCSV, requireIbgeValue, resolveBairro, type BairroMatch, type Row } from "./lib.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Paths to CSV files (compiled JS is in build/, CSVs are in ../data/)
const CSV_BAIRROS_PATH = path.resolve(__dirname, "..", "data", "bairros_natal.csv");
const CSV_ESGOTAMENTO_PATH = path.resolve(__dirname, "..", "data", "esgotamento_por_bairro_natal.csv");
const CSV_RENDA_PATH = path.resolve(__dirname, "..", "data", "renda_por_bairro_natal.csv");

const NATAL_ID = "2408102";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

// Neighborhood data is static (Censo 2022), so it is read once and indexed by bairro code.
type BairroData = { bairros: Row[]; esgotamento: Map<string, Row>; renda: Map<string, Row> };
let bairroData: BairroData | null = null;
function loadData(): BairroData {
  if (!bairroData) {
    const bairros = parseCSV(CSV_BAIRROS_PATH);
    const esgotamento = parseCSV(CSV_ESGOTAMENTO_PATH);
    const renda = parseCSV(CSV_RENDA_PATH);
    if (bairros.length === 0 || esgotamento.length === 0 || renda.length === 0) {
      throw new Error("não foi possível carregar os CSVs de bairros da pasta data/.");
    }
    const byCode = (rows: Row[]) => new Map(rows.map((r) => [r.codigo_bairro, r]));
    bairroData = { bairros, esgotamento: byCode(esgotamento), renda: byCode(renda) };
  }
  return bairroData;
}

const EXEMPLOS_BAIRROS = "'Ponta Negra', 'Tirol', 'Alecrim'";

function describeMiss(query: unknown, match: Exclude<BairroMatch, { status: "found" }>): string {
  if (match.status === "ambiguous") {
    const names = match.candidates.map((c) => c.bairro).join(", ");
    return `'${String(query).trim()}' corresponde a mais de um bairro de Natal: ${names}. Informe o nome completo ou o código de 10 dígitos.`;
  }
  if ((typeof query !== "string" && typeof query !== "number") || String(query).trim() === "") {
    return `Parâmetro 'query' obrigatório: informe o nome do bairro (ex: ${EXEMPLOS_BAIRROS}) ou o código de 10 dígitos.`;
  }
  return `Bairro '${String(query).trim()}' não encontrado em Natal. Exemplos de nomes válidos: ${EXEMPLOS_BAIRROS}. Use list_neighborhoods para ver os 36 bairros.`;
}

/** Resolves the `query` argument of the per-bairro tools to one bairro, or to an error result. */
function findBairro(args: unknown): { bairro: Row; error?: undefined } | { bairro?: undefined; error: ToolResult } {
  const query = (args as { query?: unknown } | undefined)?.query;
  const match = resolveBairro(loadData().bairros, query);
  if (match.status === "found") return { bairro: match.bairro };
  return { error: fail(describeMiss(query, match)) };
}

type Serie = Record<string, string> | undefined;

/** Most recent period of a series, e.g. { year: "2023", value: 31162043 }. */
function latestValue(serie: Serie, label: string): { year: string; value: number } {
  const year = Object.keys(serie ?? {}).sort().at(-1);
  if (!year) throw new Error(`a API do IBGE não retornou nenhum período para ${label}.`);
  return { year, value: requireIbgeValue(serie?.[year], `${label} (${year})`) };
}

// User-Agent required for IBGE calls
const FETCH_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) MCP-Natal-Server/1.0"
};

// Interface for API call wrapper
async function fetchJson(url: string): Promise<any> {
  const response = await fetch(url, { headers: FETCH_HEADERS });
  if (!response.ok) {
    throw new Error(`IBGE API returned status ${response.status}`);
  }
  return response.json();
}

/**
 * Main Server Class
 */
class NatalMcpServer {
  private server: Server;

  constructor() {
    this.server = new Server(
      {
        name: "mcp-ibge-natal",
        version: "1.0.0",
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.setupToolHandlers();

    // Error handling
    this.server.onerror = (error) => console.error("[MCP Error]", error);
  }

  private setupToolHandlers() {
    // 1. List available tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          // DEMOGRAPHICS & POPULATION
          {
            name: "get_total_population",
            description: "Obtém a população total residente de Natal (Censo 2022).",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "get_population_by_age_group",
            description: "Obtém a população de Natal desaggregada por faixas etárias (Censo 2022).",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "get_population_history",
            description: "Obtém a série histórica de estimativas populacionais de Natal dos últimos anos, indicando a base (Censo 2010 ou Censo 2022) de cada estimativa.",
            inputSchema: { type: "object", properties: {} },
          },
          // ECONOMY & INCOME
          {
            name: "get_gdp_pib",
            description: "Obtém o Produto Interno Bruto (PIB) a preços correntes de Natal, no ano mais recente divulgado pelo IBGE.",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "compare_gdp_neighbors",
            description: "Compara o PIB de Natal com Parnamirim, São Gonçalo do Amarante e Mossoró, no ano mais recente divulgado pelo IBGE.",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "get_average_income",
            description: "Obtém a renda nominal média e mediana mensal do trabalhador de 14 anos ou mais em Natal (Censo 2022).",
            inputSchema: { type: "object", properties: {} },
          },
          // HOUSING & SANITATION
          {
            name: "get_households_count",
            description: "Obtém o número de domicílios particulares permanentes ocupados de Natal (Censo 2022).",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "get_density_area",
            description: "Obtém a densidade demográfica (hab/km2) e a área territorial total (km2) de Natal (Censo 2022).",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "get_city_sanitation",
            description: "Obtém o panorama geral de cobertura do esgotamento sanitário de Natal (Censo 2022).",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "get_literacy_rate",
            description: "Obtém a taxa de alfabetização das pessoas de 15 anos ou mais de idade em Natal (Censo 2022).",
            inputSchema: { type: "object", properties: {} },
          },
          // NEIGHBORHOODS (OFFLINE LOCAL DATA)
          {
            name: "list_neighborhoods",
            description: "Lista todos os 36 bairros de Natal com sua área, população total, densidade demográfica e número de domicílios.",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "get_neighborhood_demographics",
            description: "Obtém dados detalhados de demografia e domicílios (ocupados, vagos, uso ocasional) de um bairro específico de Natal.",
            inputSchema: {
              type: "object",
              properties: {
                query: {
                  type: "string",
                  description: "Nome do bairro, com ou sem acento (ex: 'Ponta Negra', 'Tirol'), ou o código de 10 dígitos (ex: '2408102034'). Nomes parciais só são aceitos se identificarem um único bairro.",
                },
              },
              required: ["query"],
            },
          },
          {
            name: "get_neighborhood_sanitation",
            description: "Obtém o detalhamento completo dos tipos de esgotamento sanitário e porcentagem de adequação de um bairro específico de Natal.",
            inputSchema: {
              type: "object",
              properties: {
                query: {
                  type: "string",
                  description: "Nome do bairro, com ou sem acento (ex: 'Ponta Negra', 'Tirol'), ou o código de 10 dígitos. Nomes parciais só são aceitos se identificarem um único bairro.",
                },
              },
              required: ["query"],
            },
          },
          {
            name: "compare_neighborhoods",
            description: "Compara dados demográficos, habitacionais e de saneamento de múltiplos bairros de Natal.",
            inputSchema: {
              type: "object",
              properties: {
                bairros: {
                  type: "array",
                  items: { type: "string" },
                  description: "Lista de nomes ou códigos de bairros para comparação (mínimo 2).",
                },
              },
              required: ["bairros"],
            },
          },
          {
            name: "get_neighborhood_income",
            description: "Obtém o rendimento nominal médio e mediano mensal do responsável pelo domicílio em um bairro específico de Natal (Censo 2022). Atenção: é a renda do responsável (chefe) do domicílio, universo distinto da renda municipal.",
            inputSchema: {
              type: "object",
              properties: {
                query: {
                  type: "string",
                  description: "Nome do bairro, com ou sem acento (ex: 'Ponta Negra', 'Tirol'), ou o código de 10 dígitos. Nomes parciais só são aceitos se identificarem um único bairro.",
                },
              },
              required: ["query"],
            },
          },
          {
            name: "rank_neighborhoods_by_income",
            description: "Ranqueia os bairros de Natal pela renda média mensal do responsável pelo domicílio (Censo 2022). Use order='top' para os mais ricos, 'bottom' para os mais pobres.",
            inputSchema: {
              type: "object",
              properties: {
                order: {
                  type: "string",
                  enum: ["top", "bottom"],
                  description: "top = maiores rendas, bottom = menores rendas. Padrão: top.",
                },
                limit: {
                  type: "number",
                  description: "Quantos bairros listar (1–36). Padrão: 10.",
                },
              },
            },
          },
        ],
      };
    });

    // 2. Call tool execution
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        switch (name) {
          // ======================= LIVE API CALLS =======================
          case "get_total_population": {
            const url = "https://servicodados.ibge.gov.br/api/v3/agregados/9514/periodos/2022/variaveis/93?localidades=N6[2408102]";
            const data = await fetchJson(url);
            const val = requireIbgeValue(data[0]?.resultados?.[0]?.series?.[0]?.serie?.["2022"], "a população residente");
            return {
              content: [
                {
                  type: "text",
                  text: `**População Residente de Natal (Censo 2022)**: ${val.toLocaleString("pt-BR")} pessoas.\n\n*Fonte: IBGE - Censo Demográfico 2022 (Agregado 9514)*`,
                },
              ],
            };
          }

          case "get_population_by_age_group": {
            const url = "https://servicodados.ibge.gov.br/api/v3/agregados/9514/periodos/2022/variaveis/93?localidades=N6[2408102]&classificacao=2[6794]|287[93070,93084,93085,93086,93087,93088,93089,93090,93091,93092,93093,93094,93095,93096,93097,93098,49108,49109,60040,60041,6653]";
            const data = await fetchJson(url);
            const resultados = data[0]?.resultados || [];

            let mdTable = "| Faixa Etária | População (2022) | Proporção (%) |\n| --- | --- | --- |\n";
            let totalPop = 0;

            // First calculate total to show proportions
            const list = resultados.map((r: any) => {
              const label = Object.values(r.classificacoes.find((c: any) => c.id === "287")?.categoria || {})[0] as string;
              const val = requireIbgeValue(r.series?.[0]?.serie?.["2022"], `a população de ${label}`);
              totalPop += val;
              return { label, val };
            });

            list.forEach((item: any) => {
              const prop = totalPop > 0 ? ((item.val / totalPop) * 100).toFixed(2) : "0";
              mdTable += `| ${item.label} | ${item.val.toLocaleString("pt-BR")} | ${prop}% |\n`;
            });

            mdTable += `| **Total Analisado** | **${totalPop.toLocaleString("pt-BR")}** | **100.00%** |\n`;

            return {
              content: [
                {
                  type: "text",
                  text: `### Pirâmide/Faixa Etária de Natal (Censo 2022)\n\n${mdTable}\n\n*Fonte: IBGE - Censo Demográfico 2022 (Agregado 9514)*`,
                },
              ],
            };
          }

          case "get_population_history": {
            const url = "https://servicodados.ibge.gov.br/api/v3/agregados/6579/periodos/-6/variaveis/9324?localidades=N6[2408102]";
            const data = await fetchJson(url);
            const series = data[0]?.resultados[0]?.series[0]?.serie || {};

            let mdTable = "| Ano | Estimativa Populacional | Base da estimativa |\n| --- | --- | --- |\n";
            Object.entries(series)
              .sort(([yearA], [yearB]) => yearA.localeCompare(yearB))
              .forEach(([year, val]) => {
                const pop = requireIbgeValue(val, `a estimativa populacional de ${year}`);
                const base = Number(year) <= 2021 ? "Projeção a partir do Censo 2010" : "Censo 2022";
                mdTable += `| ${year} | ${pop.toLocaleString("pt-BR")} hab. | ${base} |\n`;
              });

            return {
              content: [
                {
                  type: "text",
                  text: `### Evolução Populacional de Natal (Estimativas Anuais)\n\n${mdTable}\n\n*Atenção — quebra de série: as estimativas até 2021 eram projeções feitas a partir do Censo 2010 e superestimaram a população. O Censo 2022 contou 751.300 habitantes, e as estimativas de 2024 em diante partem dessa contagem. A diferença entre 2021 e 2024 é uma revisão de base, não uma perda real de população. O IBGE não divulgou estimativas para 2022 e 2023.*\n*Fonte: IBGE - Estimativas de População (Agregado 6579)*`,
                },
              ],
            };
          }

          case "get_gdp_pib": {
            const url = "https://servicodados.ibge.gov.br/api/v3/agregados/5938/periodos/-1/variaveis/37?localidades=N6[2408102]";
            const data = await fetchJson(url);
            const { year, value: valThousandReais } = latestValue(data[0]?.resultados?.[0]?.series?.[0]?.serie, "o PIB de Natal");
            const valBillion = (valThousandReais / 1000000).toFixed(2);

            return {
              content: [
                {
                  type: "text",
                  text: `**Produto Interno Bruto (PIB) de Natal (${year})**:\n- R$ ${valThousandReais.toLocaleString("pt-BR")} mil\n- **R$ ${valBillion} bilhões** (PIB a preços correntes).\n\n*Fonte: IBGE - Produto Interno Bruto dos Municípios (Agregado 5938)*`,
                },
              ],
            };
          }

          case "compare_gdp_neighbors": {
            const url = "https://servicodados.ibge.gov.br/api/v3/agregados/5938/periodos/-1/variaveis/37?localidades=N6[2408102,2403251,2412005,2408003]";
            const data = await fetchJson(url);
            const seriesList: any[] = data[0]?.resultados?.[0]?.series || [];

            const list = seriesList.map((s: any) => {
              const name: string = s.localidade.nome;
              const { year, value: val } = latestValue(s.serie, `o PIB de ${name}`);
              return { id: String(s.localidade.id), name, year, val };
            });
            const natal = list.find((item) => item.id === NATAL_ID);
            if (!natal) throw new Error("a API do IBGE não retornou o PIB de Natal.");
            const year = natal.year;

            let mdTable = `| Município | PIB ${year} (Mil R$) | PIB ${year} (Bilhões R$) | Comparativo com Natal |\n| --- | --- | --- | --- |\n`;
            list.sort((a, b) => b.val - a.val).forEach((item) => {
              const billion = (item.val / 1000000).toFixed(2);
              const ratioStr = item.id === NATAL_ID
                ? "Referência (1.0x)"
                : `${(item.val / natal.val).toFixed(2)}x o PIB de Natal`;
              mdTable += `| ${item.name} | R$ ${item.val.toLocaleString("pt-BR")} | R$ ${billion} | ${ratioStr} |\n`;
            });

            return {
              content: [
                {
                  type: "text",
                  text: `### Comparativo de PIB - Natal vs. Vizinhos da RM & Mossoró (${year})\n\n${mdTable}\n\n*Fonte: IBGE - PIB dos Municípios (Agregado 5938)*`,
                },
              ],
            };
          }

          case "get_average_income": {
            const url = "https://servicodados.ibge.gov.br/api/v3/agregados/10280/periodos/2022/variaveis/13536|13537?localidades=N6[2408102]&classificacao=2[6794]|11913[96165]";
            const data = await fetchJson(url);

            const mediaObj = data.find((v: any) => v.id === "13536");
            const medianaObj = data.find((v: any) => v.id === "13537");

            const mediaVal = requireIbgeValue(mediaObj?.resultados?.[0]?.series?.[0]?.serie?.["2022"], "o rendimento médio");
            const medianaVal = requireIbgeValue(medianaObj?.resultados?.[0]?.series?.[0]?.serie?.["2022"], "o rendimento mediano");

            return {
              content: [
                {
                  type: "text",
                  text: `### Rendimento Mensal do Trabalhador em Natal (Censo 2022)\n\nBase: Pessoas de 14 anos ou mais de idade, ocupadas na semana de referência com rendimento.\n\n- **Rendimento Nominal Médio**: R$ ${mediaVal.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}\n- **Rendimento Nominal Mediano**: R$ ${medianaVal.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}\n\n*O rendimento mediano indica que metade dos trabalhadores recebe até R$ ${medianaVal.toLocaleString("pt-BR")}, sendo um forte indicador da realidade distributiva local.*\n*Fonte: IBGE - Censo Demográfico 2022 (Agregado 10280)*`,
                },
              ],
            };
          }

          case "get_households_count": {
            const url = "https://servicodados.ibge.gov.br/api/v3/agregados/4712/periodos/2022/variaveis/381?localidades=N6[2408102]";
            const data = await fetchJson(url);
            const val = requireIbgeValue(data[0]?.resultados?.[0]?.series?.[0]?.serie?.["2022"], "o número de domicílios");

            return {
              content: [
                {
                  type: "text",
                  text: `**Domicílios Particulares Permanentes Ocupados em Natal (Censo 2022)**: ${val.toLocaleString("pt-BR")} domicílios.\n\n*Fonte: IBGE - Censo Demográfico 2022 (Agregado 4712)*`,
                },
              ],
            };
          }

          case "get_density_area": {
            const url = "https://servicodados.ibge.gov.br/api/v3/agregados/4714/periodos/2022/variaveis/614|6318?localidades=N6[2408102]";
            const data = await fetchJson(url);

            const densObj = data.find((v: any) => v.id === "614");
            const areaObj = data.find((v: any) => v.id === "6318");

            const density = requireIbgeValue(densObj?.resultados?.[0]?.series?.[0]?.serie?.["2022"], "a densidade demográfica");
            const area = requireIbgeValue(areaObj?.resultados?.[0]?.series?.[0]?.serie?.["2022"], "a área territorial");

            return {
              content: [
                {
                  type: "text",
                  text: `### Território e Densidade - Natal (RN)\n\n- **Área Territorial**: ${area.toLocaleString("pt-BR")} km²\n- **Densidade Demográfica**: ${density.toLocaleString("pt-BR")} hab/km²\n\n*Fonte: IBGE - Censo Demográfico 2022 (Agregado 4714)*`,
                },
              ],
            };
          }

          case "get_city_sanitation": {
            const url = "https://servicodados.ibge.gov.br/api/v3/agregados/6805/periodos/2022/variaveis/381?localidades=N6[2408102]&classificacao=11558[all]";
            const data = await fetchJson(url);
            const resultados = data[0]?.resultados || [];

            // Classificação 11558: 46292 = Total; 46290 = subtotal "Rede geral, rede pluvial ou
            // fossa ligada à rede" (soma de 72110 + 72111). Total e subtotal ficam fora das
            // linhas da tabela para que as proporções somem 100%.
            const CAT_TOTAL = "46292";
            const CAT_ADEQUADO = "46290";

            const list = resultados.map((r: any) => {
              const [id, label] = Object.entries(r.classificacoes?.[0]?.categoria || {})[0] as [string, string];
              const val = requireIbgeValue(r.series?.[0]?.serie?.["2022"], `o esgotamento "${label}"`);
              return { id, label, val };
            });

            const totalItem = list.find((item: any) => item.id === CAT_TOTAL);
            const adequadoItem = list.find((item: any) => item.id === CAT_ADEQUADO);
            if (!totalItem || !adequadoItem || totalItem.val <= 0) {
              throw new Error("a API do IBGE não retornou o total ou o subtotal adequado do esgotamento sanitário.");
            }
            const totalDom: number = totalItem.val;

            let mdTable = "| Tipo de Esgotamento | Domicílios Ocupados | Proporção (%) |\n| --- | --- | --- |\n";
            list.filter((item: any) => item.id !== CAT_TOTAL && item.id !== CAT_ADEQUADO)
              .sort((a: any, b: any) => b.val - a.val)
              .forEach((item: any) => {
                const prop = ((item.val / totalDom) * 100).toFixed(2);
                mdTable += `| ${item.label} | ${item.val.toLocaleString("pt-BR")} | ${prop}% |\n`;
              });

            mdTable += `| **Total Geral de Domicílios** | **${totalDom.toLocaleString("pt-BR")}** | **100.00%** |\n`;

            const pctAdeq = ((adequadoItem.val / totalDom) * 100).toFixed(2);

            return {
              content: [
                {
                  type: "text",
                  text: `### Cobertura de Esgotamento Sanitário em Natal (Censo 2022)\n\n${mdTable}\n\n- **Esgotamento Sanitário Adequado** (rede geral ou pluvial + fossa ligada à rede): ${adequadoItem.val.toLocaleString("pt-BR")} domicílios — **${pctAdeq}%** de cobertura.\n\n*Fonte: IBGE - Censo Demográfico 2022 (Agregado 6805)*`,
                },
              ],
            };
          }

          case "get_literacy_rate": {
            const url = "https://servicodados.ibge.gov.br/api/v3/agregados/9543/periodos/2022/variaveis/2513?localidades=N6[2408102]";
            const data = await fetchJson(url);
            const val = requireIbgeValue(data[0]?.resultados?.[0]?.series?.[0]?.serie?.["2022"], "a taxa de alfabetização");
            return {
              content: [
                {
                  type: "text",
                  text: `**Taxa de Alfabetização de Natal (Censo 2022)**: ${val.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}% das pessoas de 15 anos ou mais de idade são alfabetizadas.\n\n*Fonte: IBGE - Censo Demográfico 2022 (Agregado 9543)*`,
                },
              ],
            };
          }

          // ======================= LOCAL CSV TOOLS =======================
          case "list_neighborhoods": {
            const { bairros, renda } = loadData();

            let mdTable = "| Código | Bairro | Área (km²) | População | Densidade (hab/km²) | Média Moradores/Dom. | Renda média resp. (R$) |\n| --- | --- | --- | --- | --- | --- | --- |\n";
            [...bairros]
              .sort((a, b) => Number(b.populacao_residente) - Number(a.populacao_residente))
              .forEach((b) => {
                const rendaVal = renda.get(b.codigo_bairro)?.rendimento_medio_responsavel;
                const rendaStr = rendaVal
                  ? Number(rendaVal).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                  : "—";
                mdTable += `| ${b.codigo_bairro} | ${b.bairro} | ${Number(b.area_km2).toFixed(4)} | ${Number(b.populacao_residente).toLocaleString("pt-BR")} | ${Number(b.densidade_hab_km2).toFixed(2)} | ${b.media_moradores_domicilio} | ${rendaStr} |\n`;
              });

            return {
              content: [
                {
                  type: "text",
                  text: `### Lista de Bairros de Natal (Ordenada por População)\n\nEsta tabela lista os 36 bairros de Natal, que somam **751.300 habitantes** — total que coincide com a população do município no Censo 2022.\n\n${mdTable}\n\n*Nota: "Renda média resp." é o rendimento nominal médio mensal do responsável pelo domicílio (Censo 2022) — universo distinto da renda de todos os trabalhadores de 14+ anos.*\n*Fonte: Planilha Local com Dados Preprocessados do Censo 2022*`,
                },
              ],
            };
          }

          case "get_neighborhood_demographics": {
            const found = findBairro(args);
            if (found.error) return found.error;
            const b = found.bairro;

            const pop = Number(b.populacao_residente).toLocaleString("pt-BR");
            const dens = Number(b.densidade_hab_km2).toLocaleString("pt-BR", { maximumFractionDigits: 2 });
            const area = Number(b.area_km2).toLocaleString("pt-BR", { maximumFractionDigits: 4 });
            const totalDom = Number(b.domicilios_particulares_total).toLocaleString("pt-BR");
            const ocup = Number(b.domicilios_ocupados).toLocaleString("pt-BR");
            const ocas = Number(b.domicilios_uso_ocasional).toLocaleString("pt-BR");
            const vagos = Number(b.domicilios_vagos).toLocaleString("pt-BR");
            const pctVagos = (Number(b.pct_nao_ocupados) * 100).toFixed(2);

            return {
              content: [
                {
                  type: "text",
                  text: `### Perfil Demográfico: Bairro **${b.bairro}** (Censo 2022)\n` +
                        `- **Código IBGE**: ${b.codigo_bairro}\n` +
                        `- **Área**: ${area} km²\n` +
                        `- **População Residente**: ${pop} habitantes\n` +
                        `- **Densidade Demográfica**: ${dens} hab/km²\n` +
                        `- **Média de moradores por domicílio**: ${b.media_moradores_domicilio}\n\n` +
                        `#### Estatísticas de Domicílios Particulares:\n` +
                        `- **Total de Domicílios**: ${totalDom}\n` +
                        `  - **Ocupados (Permanentes)**: ${ocup} (${( (Number(b.domicilios_ocupados)/Number(b.domicilios_particulares_total))*100 ).toFixed(1)}%)\n` +
                        `  - **Uso Ocasional**: ${ocas} (${( (Number(b.domicilios_uso_ocasional)/Number(b.domicilios_particulares_total))*100 ).toFixed(1)}%)\n` +
                        `  - **Vagos**: ${vagos} (${( (Number(b.domicilios_vagos)/Number(b.domicilios_particulares_total))*100 ).toFixed(1)}%)\n` +
                        `- **Percentual de Domicílios Não-Ocupados**: **${pctVagos}%**\n\n` +
                        `*Fonte: Planilha Local / Censo Demográfico 2022*`,
                },
              ],
            };
          }

          case "get_neighborhood_sanitation": {
            const found = findBairro(args);
            if (found.error) return found.error;
            const esg = loadData().esgotamento.get(found.bairro.codigo_bairro);
            if (!esg) return fail(`Não há dados de esgotamento sanitário para o bairro ${found.bairro.bairro}.`);

            const pctAdeq = (Number(esg.pct_adequado) * 100).toFixed(2);
            const total = Number(esg.total_domicilios_esgotamento).toLocaleString("pt-BR");

            let mdTable = "| Tipo de Esgotamento | Domicílios | Proporção (%) |\n| --- | --- | --- |\n";
            const keys = [
              { name: "Rede geral ou pluvial", val: Number(esg.rede_geral_ou_pluvial) },
              { name: "Fossa séptica ligada à rede", val: Number(esg.fossa_septica_ligada_rede) },
              { name: "Fossa séptica não ligada à rede", val: Number(esg.fossa_septica_nao_ligada_rede) },
              { name: "Fossa rudimentar ou buraco", val: Number(esg.fossa_rudimentar_ou_buraco) },
              { name: "Vala aberta", val: Number(esg.vala) },
              { name: "Rio/lago/córrego/mar", val: Number(esg.rio_lago_corrego_mar) },
              { name: "Outra forma de descarte", val: Number(esg.outra_forma) },
              { name: "Sem banheiro ou sanitário", val: Number(esg.sem_banheiro_sanitario) },
            ];

            keys.sort((a, b) => b.val - a.val).forEach((k) => {
              const prop = Number(esg.total_domicilios_esgotamento) > 0
                ? ((k.val / Number(esg.total_domicilios_esgotamento)) * 100).toFixed(2)
                : "0";
              mdTable += `| ${k.name} | ${k.val.toLocaleString("pt-BR")} | ${prop}% |\n`;
            });

            return {
              content: [
                {
                  type: "text",
                  text: `### Perfil de Esgotamento Sanitário: Bairro **${esg.bairro}** (Censo 2022)\n\n` +
                        `- **Esgotamento Sanitário Adequado**: **${pctAdeq}%** de cobertura\n` +
                        `- **Total de Domicílios Mapeados**: ${total}\n\n` +
                        `#### Detalhamento da Rede:\n${mdTable}\n` +
                        `*(O esgotamento adequado considera a soma de domicílios ligados à Rede Geral ou Pluvial e Fossa Séptica Ligada à Rede, seguindo a metodologia oficial do IBGE).*\n\n` +
                        `*Fonte: Planilha Local / Censo Demográfico 2022*`,
                },
              ],
            };
          }

          case "compare_neighborhoods": {
            const queryList = (args as { bairros?: unknown } | undefined)?.bairros;
            if (!Array.isArray(queryList) || queryList.length < 2) {
              return fail(`Parâmetro 'bairros' inválido: envie uma lista com pelo menos dois nomes ou códigos de bairros (ex: ["Tirol", "Ponta Negra"]).`);
            }

            const { bairros: bairrosData, esgotamento, renda: rendaData } = loadData();

            // Each requested bairro appears once; anything not resolved is reported, never guessed.
            const selected = new Map<string, Row>();
            const problems: string[] = [];
            for (const q of queryList) {
              const match = resolveBairro(bairrosData, q);
              if (match.status === "found") {
                selected.set(match.bairro.codigo_bairro, match.bairro);
              } else if (match.status === "ambiguous") {
                problems.push(`'${String(q).trim()}' é ambíguo (${match.candidates.map((c) => c.bairro).join(", ")})`);
              } else {
                problems.push(`'${String(q).trim()}' não foi encontrado`);
              }
            }
            const problemsText = problems.length > 0 ? problems.join("; ") + "." : "";

            if (selected.size < 2) {
              return fail(
                `Erro: são necessários pelo menos dois bairros distintos para comparar (identificados: ${selected.size}).` +
                (problemsText ? ` Problemas: ${problemsText}` : "") +
                ` Use list_neighborhoods para ver os nomes válidos.`
              );
            }

            const results = [...selected.values()].map((b) => ({
              b,
              esg: esgotamento.get(b.codigo_bairro),
              renda: rendaData.get(b.codigo_bairro),
            }));
            const money = (v: string | undefined) =>
              v ? Number(v).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—";
            const count = (v: string | undefined) => (v ? Number(v).toLocaleString("pt-BR") : "—");

            let mdDemographics = "| Indicador | " + results.map(r => r.b.bairro).join(" | ") + " |\n";
            mdDemographics += "| --- | " + results.map(() => "---").join(" | ") + " |\n";
            mdDemographics += "| População | " + results.map(r => Number(r.b.populacao_residente).toLocaleString("pt-BR")).join(" | ") + " |\n";
            mdDemographics += "| Área (km²) | " + results.map(r => Number(r.b.area_km2).toFixed(4)).join(" | ") + " |\n";
            mdDemographics += "| Densidade (hab/km²) | " + results.map(r => Number(r.b.densidade_hab_km2).toFixed(2)).join(" | ") + " |\n";
            mdDemographics += "| Média Moradores/Dom | " + results.map(r => r.b.media_moradores_domicilio).join(" | ") + " |\n";
            mdDemographics += "| Domicílios Totais | " + results.map(r => Number(r.b.domicilios_particulares_total).toLocaleString("pt-BR")).join(" | ") + " |\n";
            mdDemographics += "| % Domicílios Não-Ocupados | " + results.map(r => (Number(r.b.pct_nao_ocupados) * 100).toFixed(2) + "%").join(" | ") + " |\n";
            mdDemographics += "| Renda média do responsável (R$) | " + results.map(r => money(r.renda?.rendimento_medio_responsavel)).join(" | ") + " |\n";
            mdDemographics += "| Renda mediana do responsável (R$) | " + results.map(r => money(r.renda?.rendimento_mediano_responsavel)).join(" | ") + " |\n";

            let mdSanitation = "| Indicador de Saneamento | " + results.map(r => r.b.bairro).join(" | ") + " |\n";
            mdSanitation += "| --- | " + results.map(() => "---").join(" | ") + " |\n";
            mdSanitation += "| % Esgotamento Adequado | " + results.map(r => r.esg ? (Number(r.esg.pct_adequado) * 100).toFixed(2) + "%" : "—").join(" | ") + " |\n";
            mdSanitation += "| Rede Geral ou Pluvial (Dom.) | " + results.map(r => count(r.esg?.rede_geral_ou_pluvial)).join(" | ") + " |\n";
            mdSanitation += "| Fossa Séptica Ligada Rede (Dom.) | " + results.map(r => count(r.esg?.fossa_septica_ligada_rede)).join(" | ") + " |\n";
            mdSanitation += "| Fossa Rudimentar/Buraco (Dom.) | " + results.map(r => count(r.esg?.fossa_rudimentar_ou_buraco)).join(" | ") + " |\n";
            mdSanitation += "| Sem Banheiro/Sanitário (Dom.) | " + results.map(r => count(r.esg?.sem_banheiro_sanitario)).join(" | ") + " |\n";

            return {
              content: [
                {
                  type: "text",
                  text: `### Tabela Comparativa de Bairros de Natal\n\n` +
                        (problemsText ? `**Atenção — bairros fora da comparação:** ${problemsText}\n\n` : "") +
                        `#### Comparativo Demográfico e Habitacional:\n\n${mdDemographics}\n\n` +
                        `*Nota: "Renda do responsável" é o rendimento nominal mensal do responsável pelo domicílio (Censo 2022) — universo distinto da renda de todos os trabalhadores de 14+ anos.*\n\n` +
                        `#### Comparativo de Saneamento Básico (Esgotamento):\n\n${mdSanitation}\n\n` +
                        `*Fonte: Planilha Local / Censo Demográfico 2022*`,
                },
              ],
            };
          }

          case "get_neighborhood_income": {
            const found = findBairro(args);
            if (found.error) return found.error;
            const rendaData = [...loadData().renda.values()];
            const renda = loadData().renda.get(found.bairro.codigo_bairro);
            if (!renda) return fail(`Não há dados de renda para o bairro ${found.bairro.bairro}.`);

            const medio = Number(renda.rendimento_medio_responsavel);
            const mediano = Number(renda.rendimento_mediano_responsavel);
            const responsaveis = Number(renda.responsaveis);

            // Calculate rank (1 = highest income)
            const sorted = [...rendaData].sort((a, b) => Number(b.rendimento_medio_responsavel) - Number(a.rendimento_medio_responsavel));
            const rank = sorted.findIndex((x) => x.codigo_bairro === renda.codigo_bairro) + 1;
            const total = sorted.length;

            return {
              content: [
                {
                  type: "text",
                  text: `### Rendimento do Responsável pelo Domicílio: Bairro **${renda.bairro}** (Censo 2022)\n\n` +
                        `- **Renda média do responsável**: R$ ${medio.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}\n` +
                        `- **Renda mediana do responsável**: R$ ${mediano.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}\n` +
                        `- **Número de responsáveis pelo domicílio**: ${responsaveis.toLocaleString("pt-BR")}\n` +
                        `- **Ranking em renda média**: **${rank}º de ${total}** bairros de Natal\n\n` +
                        `*Atenção: estes valores referem-se à renda do responsável (chefe) pelo domicílio — universo distinto da renda de todos os trabalhadores de 14+ anos usada na ferramenta get_average_income. Não são diretamente comparáveis.*\n\n` +
                        `*Fonte: IBGE - Censo 2022 (Rendimento do Responsável)*`,
                },
              ],
            };
          }

          case "rank_neighborhoods_by_income": {
            const { order = "top", limit = 10 } = (args as { order?: unknown; limit?: unknown } | undefined) || {};
            if (order !== "top" && order !== "bottom") {
              return fail(`Parâmetro 'order' inválido: use "top" (maiores rendas) ou "bottom" (menores rendas).`);
            }
            const limitNum = typeof limit === "string" && limit.trim() !== "" ? Number(limit) : limit;
            if (typeof limitNum !== "number" || !Number.isFinite(limitNum)) {
              return fail(`Parâmetro 'limit' inválido: informe um número inteiro entre 1 e 36.`);
            }
            const rendaData = [...loadData().renda.values()];
            const clampedLimit = Math.max(1, Math.min(rendaData.length, Math.round(limitNum)));

            const sorted = rendaData.sort((a, b) => {
              const diff = Number(b.rendimento_medio_responsavel) - Number(a.rendimento_medio_responsavel);
              return order === "bottom" ? -diff : diff;
            });

            const sliced = sorted.slice(0, clampedLimit);
            const orderLabel = order === "bottom" ? "Menores Rendas" : "Maiores Rendas";

            let mdTable = "| Posição | Bairro | Renda média (R$) | Renda mediana (R$) | Nº responsáveis |\n| --- | --- | --- | --- | --- |\n";
            sliced.forEach((r, idx) => {
              const medio = Number(r.rendimento_medio_responsavel).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
              const mediano = Number(r.rendimento_mediano_responsavel).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
              const resp = Number(r.responsaveis).toLocaleString("pt-BR");
              mdTable += `| ${idx + 1}º | ${r.bairro} | R$ ${medio} | R$ ${mediano} | ${resp} |\n`;
            });

            return {
              content: [
                {
                  type: "text",
                  text: `### Ranking de Bairros de Natal por Renda do Responsável — ${orderLabel} (Censo 2022)\n\n${mdTable}\n\n` +
                        `*Atenção: estes valores referem-se à renda do responsável (chefe) pelo domicílio — universo distinto da renda de todos os trabalhadores de 14+ anos. Não são diretamente comparáveis com a renda municipal.*\n\n` +
                        `*Fonte: IBGE - Censo 2022 (Rendimento do Responsável)*`,
                },
              ],
            };
          }

          default:
            throw new McpError(ErrorCode.MethodNotFound, `Tool ${name} not found`);
        }
      } catch (error: any) {
        console.error(`Error executing tool ${name}:`, error);
        return {
          content: [
            {
              type: "text",
              text: `Erro ao executar a ferramenta '${name}': ${error?.message || error}`,
            },
          ],
          isError: true,
        };
      }
    });
  }

  public async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error("Natal IBGE MCP Server running on Stdio!");
  }
}

const server = new NatalMcpServer();
server.run().catch((error) => {
  console.error("Fatal error running server:", error);
  process.exit(1);
});
