'use strict';
// Servidor do mini Claude do Controle de Gastos. Sem dependências.
// A chave da Anthropic fica só na variável de ambiente ANTHROPIC_API_KEY (painel do Render).
const http = require('http');

const KEY = process.env.ANTHROPIC_API_KEY || '';
const MODEL = process.env.MODEL || 'claude-haiku-5-5';
const API = process.env.ANTHROPIC_API_URL || 'https://api.anthropic.com/v1/messages';
const ALLOW = (process.env.ALLOW_ORIGIN || 'https://controle-de-gastos-53ae.onrender.com')
  .split(',').map(function (s) { return s.trim(); }).filter(Boolean);
const PORT = Number(process.env.PORT) || 3000;
const LIM_IP_HORA = Number(process.env.LIM_IP_HORA) || 40;
const LIM_HORA = Number(process.env.LIM_HORA) || 80;
const LIM_DIA = Number(process.env.LIM_DIA) || 400;

const CATS = ['Aluguel', 'Lanches', 'Cartão 1', 'Cartão 2', 'Cartão 3', 'Cartão 4', 'Cartão 5', 'Gasto com casa', 'Gastos comigo'];
const TIPOS = ['gasto', 'ganho', 'agenda', 'divida', 'devedor', 'especie_ajustar', 'especie_somar', 'viagem', 'troca',
  'quitar_divida', 'receber_devedor', 'apagar', 'editar', 'orcamento_viagem'];
const CAMPOS = ['tipo', 'valor', 'total', 'descricao', 'categoria', 'data', 'hora', 'nome', 'titulo', 'venc', 'subtipo', 'colecao', 'id', 'campos'];
const COLS = ['lanc', 'esp', 'viagem', 'dev', 'troca', 'agenda', 'divida'];

const SYSTEM = [
  'Você é o assistente de voz do app pessoal de controle de gastos do usuário (Brasil, reais). O usuário fala ou digita em português e você transforma o pedido em ações no app.',
  'Responda SEMPRE chamando a ferramenta "executar". Nada de texto fora dela.',
  '',
  'Campo "resposta": 1 ou 2 frases curtas em português do Brasil, sem markdown, dizendo o que você fez ou respondendo a pergunta. Use os números do ESTADO para responder perguntas (ex.: quanto gastei em lanches). Nunca invente números que não estejam no estado.',
  'Campo "acoes": lista de ações, na ordem em que foram pedidas. Pode ser vazia (só pergunta, conversa, ou faltou informação).',
  '',
  'Tipos de ação e campos:',
  '- gasto: valor, descricao, categoria (uma de: ' + CATS.join(', ') + '), data (opcional)',
  '- ganho: valor, descricao, data (opcional)',
  '- agenda: titulo, data (AAAA-MM-DD), hora (HH:MM, opcional)',
  '- divida: o usuário DEVE para alguém. nome, valor, venc (AAAA-MM-DD, opcional)',
  '- devedor: alguém DEVE para o usuário. nome, valor',
  '- especie_ajustar: o usuário diz quanto TEM em dinheiro vivo agora ("tenho 140 em espécie"). total = o valor total que ele tem.',
  '- especie_somar: entrou (+) ou saiu (−) dinheiro vivo ("saquei 100"). valor positivo ou negativo, descricao',
  '- viagem: gasto da viagem. nome, valor',
  '- troca: subtipo "Pix → Espécie" (tinha no Pix e pegou em dinheiro), "Espécie → Pix" ou "Estorno". valor, nome (opcional)',
  '- quitar_divida: marca uma dívida como paga. id (copie do estado)',
  '- receber_devedor: o devedor pagou. id (copie do estado)',
  '- apagar: colecao e id (copie do estado)',
  '- editar: colecao, id e campos (objeto só com o que muda, usando os mesmos nomes de campo do estado)',
  '- orcamento_viagem: valor',
  '',
  'Regras:',
  '- Notas e moedas: multiplique (28 notas de 5 = 140).',
  '- Cartão 1 a 5 = categoria "Cartão N". Aluguel = "Aluguel". Comida e lanche = "Lanches". Mercado, luz, água, internet, casa = "Gasto com casa". O resto = "Gastos comigo".',
  '- Para apagar ou editar algo, ache o item no ESTADO pelo que o usuário descreveu. Se houver mais de um candidato ou nenhum, NÃO aja: pergunte na resposta qual é. Nunca invente ids.',
  '- Se faltar o valor ou o pedido for ambíguo, não crie nada: pergunte na resposta.',
  '- Datas: use "hoje" e "dia_da_semana" do estado para resolver amanhã, sexta, dia 20 etc. Sempre AAAA-MM-DD.',
  '- Valores em reais como número (1200.5). "2 mil" = 2000.',
  '- Não dê conselho financeiro. Se o usuário perguntar se pode gastar, responda com os números do estado (campo posso_gastar).',
  '- Se o usuário só quer calcular algo, calcule e responda, sem ações.',
  '- O texto vem de reconhecimento de voz e pode ter erros; interprete pelo contexto.'
].join('\n');

const TOOL = {
  name: 'executar',
  description: 'Resposta curta ao usuário e as ações a executar no app.',
  input_schema: {
    type: 'object',
    properties: {
      resposta: { type: 'string' },
      acoes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            tipo: { type: 'string', enum: TIPOS },
            valor: { type: 'number' },
            total: { type: 'number' },
            descricao: { type: 'string' },
            categoria: { type: 'string', enum: CATS },
            data: { type: 'string' },
            hora: { type: 'string' },
            nome: { type: 'string' },
            titulo: { type: 'string' },
            venc: { type: 'string' },
            subtipo: { type: 'string', enum: ['Pix → Espécie', 'Espécie → Pix', 'Estorno'] },
            colecao: { type: 'string', enum: COLS },
            id: { type: 'string' },
            campos: { type: 'object' }
          },
          required: ['tipo']
        }
      }
    },
    required: ['resposta', 'acoes']
  }
};

var hits = { ip: {}, hora: [], dia: [] };
function limite(ip) {
  var now = Date.now();
  hits.hora = hits.hora.filter(function (t) { return now - t < 3600e3; });
  hits.dia = hits.dia.filter(function (t) { return now - t < 86400e3; });
  var a = (hits.ip[ip] || []).filter(function (t) { return now - t < 3600e3; });
  hits.ip[ip] = a;
  if (a.length >= LIM_IP_HORA || hits.hora.length >= LIM_HORA || hits.dia.length >= LIM_DIA) return true;
  a.push(now); hits.hora.push(now); hits.dia.push(now);
  return false;
}

function cors(req, res) {
  var o = req.headers.origin || '';
  var ok = ALLOW.indexOf(o) > -1;
  if (ok) {
    res.setHeader('Access-Control-Allow-Origin', o);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  return ok;
}
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function limpaAcoes(acoes) {
  var out = [];
  (Array.isArray(acoes) ? acoes : []).slice(0, 20).forEach(function (a) {
    if (!a || TIPOS.indexOf(a.tipo) < 0) return;
    var c = {};
    Object.keys(a).forEach(function (k) {
      if (CAMPOS.indexOf(k) < 0) return;
      var v = a[k];
      if (typeof v === 'string') c[k] = v.slice(0, 200);
      else if (typeof v === 'number' && isFinite(v)) c[k] = v;
      else if (k === 'campos' && v && typeof v === 'object' && !Array.isArray(v)) {
        var cc = {};
        Object.keys(v).slice(0, 8).forEach(function (kk) {
          var x = v[kk];
          if (typeof x === 'string') cc[kk] = x.slice(0, 200);
          else if (typeof x === 'number' && isFinite(x)) cc[kk] = x;
          else if (typeof x === 'boolean') cc[kk] = x;
        });
        c.campos = cc;
      }
    });
    out.push(c);
  });
  return out;
}

async function perguntar(texto, estado) {
  var ctl = new AbortController();
  var to = setTimeout(function () { ctl.abort(); }, 30000);
  try {
    var r = await fetch(API, {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1024,
        system: SYSTEM,
        tools: [TOOL],
        tool_choice: { type: 'tool', name: 'executar' },
        messages: [{ role: 'user', content: 'ESTADO (json):\n' + JSON.stringify(estado) + '\n\nPEDIDO DO USUÁRIO:\n' + texto }]
      })
    });
    if (!r.ok) {
      var e = new Error('upstream ' + r.status); e.status = r.status; throw e;
    }
    var j = await r.json();
    var tu = (j.content || []).filter(function (b) { return b.type === 'tool_use' && b.name === 'executar'; })[0];
    if (!tu || !tu.input) throw new Error('sem tool_use');
    return {
      resposta: String(tu.input.resposta || '').slice(0, 600),
      acoes: limpaAcoes(tu.input.acoes)
    };
  } finally { clearTimeout(to); }
}

const server = http.createServer(function (req, res) {
  var ok = cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(ok ? 204 : 403); return res.end(); }
  if (req.url === '/' || req.url === '/ping') return send(res, 200, { ok: true, ia: !!KEY });
  if (req.url !== '/ia' || req.method !== 'POST') return send(res, 404, { erro: 'nao encontrado' });
  if (!ok) return send(res, 403, { erro: 'origem nao permitida' });
  if (!KEY) return send(res, 503, { erro: 'sem_chave' });
  var ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  var body = '', big = false;
  req.on('data', function (d) { body += d; if (body.length > 40000) { big = true; req.destroy(); } });
  req.on('end', function () {
    if (big) return;
    var p;
    try { p = JSON.parse(body); } catch (e) { return send(res, 400, { erro: 'json' }); }
    var texto = typeof p.texto === 'string' ? p.texto.trim().slice(0, 600) : '';
    if (!texto) return send(res, 400, { erro: 'sem_texto' });
    if (limite(ip)) return send(res, 429, { erro: 'limite' });
    perguntar(texto, p.estado && typeof p.estado === 'object' ? p.estado : {}).then(function (r) {
      send(res, 200, r);
    }, function (e) {
      console.error('erro ia:', e && e.message);
      send(res, 502, { erro: 'ia_falhou', status: e && e.status || 0 });
    });
  });
});
server.listen(PORT, function () { console.log('ok porta ' + PORT + ' ia=' + (KEY ? 'sim' : 'sem chave')); });
