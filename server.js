// Labirinto - servidor das salas online (Node + Express + Socket.IO)
// O servidor junta os jogadores e repassa as mensagens. Quem comanda os
// soldados é o navegador do anfitrião; se ele sair ou travar, outro assume.
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 4e5, pingInterval: 10000, pingTimeout: 15000 });

const PORTA = process.env.PORT || 3000;
const MAX_JOGADORES = 6;
const SILENCIO_MS = 4000; // anfitrião parado por este tempo perde o comando

app.disable('x-powered-by');
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/three.min.js', (req, res) => res.sendFile(path.join(__dirname, 'three.min.js'), { maxAge: '7d' }));
// mapas do site: qualquer arquivo terminado em .mapa.json nesta pasta aparece no menu do jogo
function mapasDoSite() {
  const lista = [];
  for (const nome of fs.readdirSync(__dirname).filter(n => n.endsWith('.mapa.json')).sort().slice(0, 40)) {
    try {
      const txt = fs.readFileSync(path.join(__dirname, nome), 'utf8');
      if (txt.length < 4e5) lista.push(JSON.parse(txt.replace(/^\uFEFF/, '')));
    } catch (e) { console.warn(`Mapa ignorado (${nome}): ${e.message}`); }
  }
  return lista;
}
const MAPAS_SITE = mapasDoSite();
app.get('/mapas', (req, res) => res.json(MAPAS_SITE));
app.get('/saude', (req, res) => res.json({ ok: true, salas: salas.size }));

const salas = new Map(); // codigo -> { jogadores: Map, anfitriao, partida, ultimoB }
const LETRAS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function novoCodigo() {
  let c;
  do c = Array.from({ length: 4 }, () => LETRAS[Math.floor(Math.random() * LETRAS.length)]).join('');
  while (salas.has(c));
  return c;
}
function resumo(codigo) {
  const s = salas.get(codigo);
  return {
    codigo, anfitriao: s.anfitriao, rolando: !!s.partida, modo: s.modo, robos: s.robos, meta: s.meta, nome: s.nome,
    jogadores: [...s.jogadores].map(([id, j]) => ({ id, nome: j.nome, cor: j.cor, pers: j.pers, time: j.time }))
  };
}
const avisar = codigo => { io.to(codigo).emit('sala', resumo(codigo)); mudou(); };

// saguão: quem ainda não entrou em nenhuma sala recebe a lista das abertas
function listaSalas() {
  return [...salas].filter(([, s]) => !s.privada).slice(-50).reverse().map(([codigo, s]) => {
    const dono = s.jogadores.get(s.anfitriao);
    return {
      codigo, nome: s.nome, meta: s.meta, dono: dono ? dono.nome : 'Jogador', n: s.jogadores.size, max: MAX_JOGADORES,
      rolando: !!s.partida, modo: s.modo, cen: s.partida ? s.partida.cen : -1, mapa: s.partida && s.partida.mapa ? limparNomeSala(s.partida.mapa.nome, '') : '', dif: s.partida ? s.partida.dif : -1
    };
  });
}
let avisoLista = null;
function mudou() { // junta mudanças próximas em um único aviso
  if (!avisoLista) avisoLista = setTimeout(() => { avisoLista = null; io.to('saguao').emit('salas', listaSalas()); }, 150);
}
const limparNome = n => String(n || 'Jogador').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 14) || 'Jogador';
const limparDif = d => [0, 1, 2].includes(d) ? d : 1;

const limparModo = d => ({ modo: d && d.modo === 'times' ? 'times' : 'coop', robos: d && [0, 1, 2, 3, 4].includes(d.robos) ? d.robos : 2, meta: d && Number.isInteger(d.meta) && d.meta >= 5 && d.meta <= 100 ? d.meta : 25 });
const limparNomeSala = (n, dono) => String(n || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 24) || `Sala de ${dono}`;
const limparPers = p => Number.isInteger(p) && p >= 0 && p < 5 ? p : 0;

function colocar(socket, codigo, nome, pers) {
  const s = salas.get(codigo);
  const usadas = new Set([...s.jogadores.values()].map(j => j.cor));
  let cor = 0;
  while (usadas.has(cor)) cor++;
  const azuis = [...s.jogadores.values()].filter(j => !j.time).length;
  const time = azuis > s.jogadores.size - azuis ? 1 : 0; // entra no time menor
  s.jogadores.set(socket.id, { nome, cor, pers: limparPers(pers), time, jogando: false });
  socket.data.sala = codigo;
  socket.leave('saguao');
  socket.join(codigo);
  mudou();
  return { id: socket.id, cor, ...resumo(codigo) };
}
function sair(socket) {
  const codigo = socket.data.sala, s = salas.get(codigo);
  socket.data.sala = null;
  if (!s) return;
  socket.leave(codigo);
  if (socket.connected) { socket.join('saguao'); socket.emit('salas', listaSalas()); }
  s.jogadores.delete(socket.id);
  if (!s.jogadores.size) { salas.delete(codigo); mudou(); return; }
  if (s.anfitriao === socket.id) trocarAnfitriao(s);
  avisar(codigo);
}
function trocarAnfitriao(s) {
  const ids = [...s.jogadores.keys()].filter(id => id !== s.anfitriao);
  const novo = ids.find(id => s.jogadores.get(id).jogando && Date.now() - s.jogadores.get(id).visto < 2000)
    || ids.find(id => s.jogadores.get(id).jogando) || ids[0];
  if (novo) s.anfitriao = novo;
  if (s.partida && ![...s.jogadores.values()].some(j => j.jogando)) s.partida = null;
  s.ultimoB = Date.now();
}

// mensagens que só o anfitrião pode mandar
const SO_ANFITRIAO = new Set(['bt', 'morte', 'ferir', 'pegou', 'reviver', 'fim', 'itens', 'item', 'boom', 'barris', 'gb']);
const LIVRES = new Set(['tj', 'dano', 'caiu', 'pega', 'levanta', 'quer', 'gr', 'gx', 'tirob', 'placar', 'pvp', 'abate']);

io.on('connection', socket => {
  // limite por jogador; os tiros têm uma cota própria, para nunca derrubarem avisos importantes
  const criarCota = (porSegundo, max) => {
    let cota = max, ultima = Date.now();
    return () => {
      const n = Date.now();
      cota = Math.min(max, cota + (n - ultima) * porSegundo / 1000);
      ultima = n;
      return cota >= 1 && (cota--, true);
    };
  };
  const permitido = criarCota(200, 500), permitidoTiro = criarCota(150, 200);
  const minha = () => salas.get(socket.data.sala);
  socket.join('saguao');
  socket.emit('salas', listaSalas());

  socket.on('criar', (d, ok) => {
    if (typeof ok !== 'function') return;
    if (salas.size >= 200) return ok({ erro: 'O servidor está cheio. Tente mais tarde.' });
    sair(socket);
    const codigo = novoCodigo();
    salas.set(codigo, { jogadores: new Map(), anfitriao: socket.id, partida: null, ultimoB: 0, privada: !!(d && d.privada), nome: limparNomeSala(d && d.sala, limparNome(d && d.nome)), ...limparModo(d) });
    ok(colocar(socket, codigo, limparNome(d && d.nome), d && d.pers));
  });
  socket.on('entrar', (d, ok) => {
    if (typeof ok !== 'function') return;
    const codigo = String((d && d.codigo) || '').toUpperCase(), s = salas.get(codigo);
    if (!s) return ok({ erro: 'Sala não encontrada. Confira o código.' });
    if (s.jogadores.has(socket.id)) return ok({ id: socket.id, cor: s.jogadores.get(socket.id).cor, ...resumo(codigo) });
    if (s.jogadores.size >= MAX_JOGADORES) return ok({ erro: 'A sala está cheia (máximo de 6 jogadores).' });
    sair(socket);
    ok(colocar(socket, codigo, limparNome(d && d.nome), d && d.pers));
    avisar(codigo);
  });
  socket.on('pers', p => {
    const s = minha();
    if (!s || !permitido()) return;
    s.jogadores.get(socket.id).pers = limparPers(p);
    avisar(socket.data.sala);
  });
  socket.on('time', t => {
    const s = minha();
    if (!s || !permitido() || (t !== 0 && t !== 1)) return;
    const j = s.jogadores.get(socket.id);
    if (s.partida && j.jogando) return; // não troca no meio da partida
    j.time = t;
    avisar(socket.data.sala);
  });
  socket.on('modo', d => {
    const s = minha();
    if (!s || s.anfitriao !== socket.id || s.partida || !permitido()) return;
    Object.assign(s, limparModo(d));
    avisar(socket.data.sala);
  });
  socket.on('sair', () => sair(socket));

  socket.on('comecar', d => {
    const s = minha();
    if (!s || s.anfitriao !== socket.id) return;
    s.partida = { semente: 1 + Math.floor(Math.random() * 2e9), dif: limparDif(d && d.dif), cen: d && Number.isInteger(d.cen) && d.cen >= 0 && d.cen < 4 ? d.cen : 0, mapa: d && d.mapa && Array.isArray(d.mapa.andares) && JSON.stringify(d.mapa).length < 3e5 ? d.mapa : undefined, modo: s.modo, robos: s.robos, meta: s.meta };
    s.ultimoB = Date.now() + 15000; // tempo para todos montarem o mapa
    for (const j of s.jogadores.values()) { j.jogando = true; j.visto = 0; }
    io.to(socket.data.sala).emit('comecou', s.partida);
    avisar(socket.data.sala);
  });
  socket.on('participar', () => {
    const s = minha();
    if (!s || !s.partida) return;
    s.jogadores.get(socket.id).jogando = true;
    socket.emit('comecou', { ...s.partida, tarde: true });
  });
  socket.on('acabou', () => {
    const s = minha();
    if (!s || s.anfitriao !== socket.id) return;
    s.partida = null;
    for (const j of s.jogadores.values()) j.jogando = false;
    avisar(socket.data.sala);
  });

  socket.on('p', p => {
    const s = minha();
    if (!s || !permitido() || !Array.isArray(p) || p.length !== 8 || !p.every(Number.isFinite)) return;
    s.jogadores.get(socket.id).visto = Date.now();
    socket.to(socket.data.sala).volatile.emit('p', socket.id, p);
  });
  socket.on('b', b => {
    const s = minha();
    if (!s || s.anfitriao !== socket.id || !permitido()) return;
    s.ultimoB = Date.now();
    socket.to(socket.data.sala).volatile.emit('b', b);
  });
  socket.on('ev', m => {
    const s = minha();
    if (!s || !m || typeof m.t !== 'string') return;
    if (!(m.t === 'bt' || m.t === 'tj' ? permitidoTiro() : permitido())) return;
    if (SO_ANFITRIAO.has(m.t) ? s.anfitriao !== socket.id : !LIVRES.has(m.t)) return;
    const msg = { t: m.t, d: m.d };
    if (m.t === 'dano' || m.t === 'pega' || m.t === 'quer' || m.t === 'tirob') io.to(s.anfitriao).emit('ev', socket.id, msg);
    else if (m.para) { if (s.jogadores.has(m.para)) io.to(m.para).emit('ev', socket.id, msg); }
    else socket.to(socket.data.sala).emit('ev', socket.id, msg);
  });
  socket.on('disconnect', () => sair(socket));
});

// se a aba do anfitrião ficou escondida ou travou, passa o comando adiante
setInterval(() => {
  const agora = Date.now();
  for (const [codigo, s] of salas) {
    if (!s.partida || s.jogadores.size < 2 || agora - s.ultimoB < SILENCIO_MS) continue;
    const ativo = [...s.jogadores].some(([id, j]) => id !== s.anfitriao && j.jogando && agora - (j.visto || 0) < 2000);
    if (ativo) { trocarAnfitriao(s); avisar(codigo); }
  }
}, 1000);

server.listen(PORTA, () => console.log(`Labirinto no ar na porta ${PORTA}`));
