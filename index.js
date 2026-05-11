require('dotenv').config();
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const axios = require('axios');
const cloudinary = require('cloudinary').v2;
const express = require('express');

// ========== OPTIMIZACIONES EXTREMAS PARA MEMORIA ==========
// Forzar un solo proceso y límites de memoria
process.env.WEB_CONCURRENCY = '1';
process.env.NODE_OPTIONS = '--max-old-space-size=384'; // Limitar Node a 384MB
process.setMaxListeners(10);

// Forzar garbage collection cada cierto tiempo
let gcInterval;
if (global.gc) {
    gcInterval = setInterval(() => {
        console.log('🧹 Forzando garbage collection...');
        global.gc();
    }, 300000); // Cada 5 minutos
} else {
    console.log('⚠️ Ejecuta node con --expose-gc para mejores resultados');
}

// ========== SERVIDOR HTTP PARA RENDER ==========
const app = express();
const PORT = process.env.PORT || 3000;

// ========== VALIDAR VARIABLES DE ENTORNO ==========
const requiredEnvVars = [
    'CLOUDINARY_CLOUD_NAME',
    'CLOUDINARY_API_KEY', 
    'CLOUDINARY_API_SECRET',
    'FLASK_API_URL',
    'WA_SECRET_TOKEN',
    'NUMERO_ASESORA1',
    'NUMERO_ASESORA2'
];

const missingVars = requiredEnvVars.filter(varName => !process.env[varName]);
if (missingVars.length > 0) {
    console.error('❌ Faltan variables de entorno requeridas:', missingVars.join(', '));
    console.error('💡 Configúralas en Render Dashboard → Environment Variables');
    if (process.env.NODE_ENV === 'production') {
        process.exit(1);
    }
}

// ── CONFIGURACIÓN CLOUDINARY ────────────────────────────────────────────────
cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
});

console.log('📸 Cloudinary configurado');

// ── CONFIGURACIÓN ────────────────────────────────────────────────────────────
const FLASK_API = process.env.FLASK_API_URL;
const WA_TOKEN = process.env.WA_SECRET_TOKEN;

const ASESORAS = {
    [process.env.NUMERO_ASESORA1]: 'asesora1',
    [process.env.NUMERO_ASESORA2]: 'asesora2',
};

console.log('📋 Asesoras configuradas:', Object.keys(ASESORAS).length);
console.log('🌐 Flask API:', FLASK_API ? '✅ Configurada' : '❌ No configurada');
console.log('🚪 Puerto HTTP:', PORT);

// Estado de conexión de cada asesora
const estadoAsesoras = {
    asesora1: { lista: false, intentos: 0, ultimo_mensaje: null, reconectando: false, cliente: null },
    asesora2: { lista: false, intentos: 0, ultimo_mensaje: null, reconectando: false, cliente: null }
};

// Monitoreo de memoria intensivo
setInterval(() => {
    const used = process.memoryUsage();
    const heapUsedMB = Math.round(used.heapUsed / 1024 / 1024);
    const heapTotalMB = Math.round(used.heapTotal / 1024 / 1024);
    console.log(`💾 Memoria: ${heapUsedMB} MB / ${heapTotalMB} MB`);
    
    // Si la memoria supera 400MB, forzar GC
    if (heapUsedMB > 400 && global.gc) {
        console.log('⚠️ Memoria alta, forzando GC urgente');
        global.gc();
    }
}, 30000); // Cada 30 segundos

// ── FUNCIÓN PARA FORZAR RECONEXIÓN ───────────────────────────────────────────
function forzarReconexion(asesora, client) {
    const timeout = 60000; // 60 segundos
    
    setTimeout(() => {
        if (!estadoAsesoras[asesora].lista && !estadoAsesoras[asesora].reconectando) {
            estadoAsesoras[asesora].intentos++;
            console.log(`⚠️ ${asesora} no está lista (intento ${estadoAsesoras[asesora].intentos}/3), forzando reconexión...`);
            
            if (estadoAsesoras[asesora].intentos <= 3) {
                estadoAsesoras[asesora].reconectando = true;
                try {
                    client.destroy();
                } catch (e) {
                    console.log(`   ⚠️ Error al destruir cliente: ${e.message}`);
                }
                setTimeout(() => {
                    console.log(`🔄 Reiniciando ${asesora}...`);
                    estadoAsesoras[asesora].reconectando = false;
                    try {
                        client.initialize();
                    } catch (e) {
                        console.log(`   ⚠️ Error al inicializar: ${e.message}`);
                    }
                }, 8000); // 8 segundos para liberar memoria
            } else {
                console.log(`❌ ${asesora} no pudo conectar después de 3 intentos`);
                console.log(`   💡 Sugerencia: Limpia la carpeta .wwebjs_auth/${asesora} y vuelve a escanear el QR`);
            }
        }
    }, timeout);
}

// ── FUNCIÓN PARA SUBIR MEDIA A CLOUDINARY ────────────────────────────────────
async function subirACloudinary(mediaData, mimetype, asesora) {
    if (!process.env.CLOUDINARY_CLOUD_NAME || 
        !process.env.CLOUDINARY_API_KEY || 
        !process.env.CLOUDINARY_API_SECRET) {
        return null;
    }
    
    try {
        let resourceType = 'auto';
        if (mimetype?.startsWith('image/')) resourceType = 'image';
        else if (mimetype?.startsWith('video/')) resourceType = 'video';
        
        const result = await cloudinary.uploader.upload(`data:${mimetype};base64,${mediaData}`, {
            folder: `whatsapp/${asesora}`,
            resource_type: resourceType,
        });
        
        console.log(`   ✅ Subido a Cloudinary`);
        return result.secure_url;
    } catch (error) {
        console.error(`   ❌ Error Cloudinary: ${error.message}`);
        return null;
    }
}

// ── FUNCIÓN PARA FORMATEAR CONTENIDO ──────────────────────────────────────────
function formatearContenido(tipo, contenido, hasMedia, mimetype) {
    if (!contenido || contenido.trim() === '') {
        if (tipo === 'call') return '📞 Llamada entrante';
        if (tipo === 'call_missed') return '📞 Llamada perdida';
        if (tipo === 'call_rejected') return '📞 Llamada rechazada';
        if (tipo === 'video_call') return '🎥 Videollamada';
        if (tipo === 'ptt') return '🎤 Nota de voz';
        if (hasMedia) {
            if (mimetype?.startsWith('image/')) return '📷 Imagen';
            if (mimetype?.startsWith('video/')) return '🎬 Video';
            if (mimetype?.startsWith('audio/')) return '🎵 Audio';
            return '📎 Archivo adjunto';
        }
        return '';
    }
    return contenido;
}

// ── ENVIAR MENSAJE A FLASK ────────────────────────────────────────────────────
async function enviarAFlask(payload) {
    try {
        const res = await axios.post(`${FLASK_API}/api/whatsapp/mensaje`, payload, {
            headers: { 
                'Content-Type': 'application/json', 
                'X-WA-Token': WA_TOKEN 
            },
            timeout: 15000, // Reducido a 15 segundos
        });
        if (res.status === 200 || res.status === 201) {
            console.log(`   ✅ Guardado en BD`);
            return true;
        }
        return false;
    } catch (err) {
        return false;
    }
}

// ── PROCESAR MENSAJE ──────────────────────────────────────────────────────────
async function procesarMensaje(msg, asesora, direccion) {
    try {
        let from = (msg.from || '').replace('@c.us', '').replace('@s.whatsapp.net', '');
        let to = (msg.to || '').replace('@c.us', '').replace('@s.whatsapp.net', '');
        
        const esGrupo = from.includes('@g.us') || to.includes('@g.us');
        const esLlamada = !msg.body && !msg.hasMedia && 
                          (msg.type === 'call' || msg.type === 'call_missed' || 
                           msg.type === 'call_rejected' || msg.type === 'video_call');
        
        let tipo = 'text';
        let hasMedia = false;
        let mimetype = null;
        let media_url = null;
        
        if (esLlamada) tipo = msg.type || 'call';
        
        if (msg.hasMedia) {
            hasMedia = true;
            try {
                const media = await msg.downloadMedia();
                if (media) {
                    mimetype = media.mimetype;
                    tipo = mimetype?.split('/')[0] || 'file';
                    const cloudinaryUrl = await subirACloudinary(media.data, mimetype, asesora);
                    if (cloudinaryUrl) media_url = cloudinaryUrl;
                }
            } catch (error) {
                tipo = 'media';
            }
        }
        
        let contenido = msg.body || '';
        if (esLlamada && !contenido) contenido = formatearContenido(tipo, '', false, null);
        if (hasMedia && !contenido) contenido = formatearContenido('media', '', true, mimetype);
        
        const emoji = esGrupo ? '👥' : (direccion === 'entrante' ? '📩' : '📤');
        const contacto = direccion === 'entrante' ? from : to;
        console.log(`\n${emoji} [${asesora}] ${direccion === 'entrante' ? '←' : '→'} ${contacto}`);
        if (contenido) console.log(`   💬 ${contenido.substring(0, 80)}`);
        if (media_url) console.log(`   🔗 URL guardada`);
        
        estadoAsesoras[asesora].ultimo_mensaje = new Date().toISOString();
        
        await enviarAFlask({
            asesora, direccion, remitente: from, destinatario: to,
            tipo, contenido, media_url,
            msg_id: msg.id?._serialized || `${Date.now()}-${Math.random()}`,
            timestamp: new Date(msg.timestamp * 1000).toISOString(),
            es_grupo: esGrupo
        });
    } catch (err) {
        console.error('❌ Error en procesarMensaje:', err.message);
    }
}

// ── CREAR CLIENTE POR ASESORA (VERSIÓN ULTRA OPTIMIZADA) ─────────────────────────────────
function crearCliente(numero, asesora) {
    const client = new Client({
        authStrategy: new LocalAuth({ clientId: asesora, dataPath: './.wwebjs_auth' }),
        puppeteer: { 
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-gpu',
                '--no-first-run',
                '--disable-web-security',
                '--disable-features=VizDisplayCompositor',
                '--disable-accelerated-2d-canvas',
                '--disable-logging',
                '--disable-background-timer-throttling',
                '--disable-backgrounding-occluded-windows',
                '--disable-renderer-backgrounding',
                '--memory-pressure-off',
                '--max_old_space_size=256',
                '--disable-extensions',
                '--disable-component-extensions-with-background-pages',
                '--disable-default-apps',
                '--mute-audio',
                '--no-default-browser-check',
                '--disable-sync',
                '--disable-translate',
                '--hide-scrollbars',
                '--disable-notifications'
            ],
        },
    });

    client.on('qr', qr => {
        console.log(`\n${'='.repeat(55)}`);
        console.log(`📱 QR para ${asesora} | número: ${numero}`);
        console.log('   WhatsApp → ⋮ → Dispositivos vinculados → Vincular');
        console.log('='.repeat(55));
        qrcode.generate(qr, { small: true });
    });

    client.on('authenticated', () => {
        console.log(`🔐 ${asesora} autenticada`);
        estadoAsesoras[asesora].intentos = 0;
    });

    client.on('auth_failure', msg => {
        console.error(`❌ Fallo autenticación ${asesora}:`, msg);
    });

    client.on('ready', () => {
        estadoAsesoras[asesora].lista = true;
        estadoAsesoras[asesora].intentos = 0;
        estadoAsesoras[asesora].reconectando = false;
        console.log(`✅ ${asesora} lista y escuchando mensajes`);
    });

    client.on('disconnected', reason => {
        console.warn(`⚠️ ${asesora} desconectada: ${reason}`);
        estadoAsesoras[asesora].lista = false;
        estadoAsesoras[asesora].reconectando = false;
        setTimeout(() => {
            if (!estadoAsesoras[asesora].lista && !estadoAsesoras[asesora].reconectando) {
                estadoAsesoras[asesora].reconectando = true;
                console.log(`🔄 Reconectando ${asesora} en 15 segundos...`);
                setTimeout(() => {
                    estadoAsesoras[asesora].reconectando = false;
                    try {
                        client.initialize();
                    } catch (e) {
                        console.log(`   ⚠️ Error al reconectar: ${e.message}`);
                    }
                }, 15000);
            }
        }, 5000);
    });

    client.on('message', async msg => { 
        if (!msg.fromMe && estadoAsesoras[asesora].lista) {
            await procesarMensaje(msg, asesora, 'entrante');
        }
    });
    
    client.on('message_create', async msg => { 
        if (msg.fromMe && estadoAsesoras[asesora].lista) {
            await procesarMensaje(msg, asesora, 'saliente');
        }
    });

    try {
        client.initialize();
    } catch (error) {
        console.error(`❌ Error al inicializar ${asesora}:`, error.message);
    }
    
    forzarReconexion(asesora, client);
    
    return client;
}

// ========== ENDPOINTS DEL SERVIDOR HTTP ==========
app.use(express.json());

app.get('/', (req, res) => {
    res.json({
        status: 'online',
        service: 'WhatsApp Service UNIAGRARIA',
        version: '2.0.0',
        timestamp: new Date().toISOString(),
        asesoras: Object.keys(ASESORAS).length,
        conexiones: {
            asesora1: {
                conectada: estadoAsesoras.asesora1?.lista || false,
                ultimo_mensaje: estadoAsesoras.asesora1?.ultimo_mensaje
            },
            asesora2: {
                conectada: estadoAsesoras.asesora2?.lista || false,
                ultimo_mensaje: estadoAsesoras.asesora2?.ultimo_mensaje
            }
        }
    });
});

app.get('/health', (req, res) => {
    res.status(200).json({ 
        status: 'alive', 
        uptime: process.uptime(),
        memory: process.memoryUsage().heapUsed / 1024 / 1024
    });
});

app.get('/status', (req, res) => {
    res.json({
        service: 'WhatsApp Service',
        status: 'running',
        asesoras_conectadas: Object.values(estadoAsesoras).filter(e => e.lista).length,
        total_asesoras: Object.keys(ASESORAS).length,
        flask_connected: FLASK_API ? true : false
    });
});

const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`✅ Servidor HTTP escuchando en puerto ${PORT}`);
    console.log(`📊 Health check disponible en /health`);
    console.log(`📈 Estado disponible en /status`);
});

// Mantener el servicio activo
setInterval(async () => {
    try {
        await axios.get(`http://localhost:${PORT}/health`, { timeout: 5000 });
    } catch (error) {}
}, 14 * 60 * 1000);

// ── ARRANCAR ──────────────────────────────────────────────────────────────────
console.log('\n🚀 Iniciando servicio WhatsApp UNIAGRARIA...\n');

async function verificarFlask() {
    try {
        await axios.get(`${FLASK_API}/api/whatsapp/stats`, { timeout: 5000 });
        console.log('✅ Conexión con Flask establecida');
        return true;
    } catch (err) {
        console.warn(`⚠️ No se pudo conectar con Flask: ${err.message}`);
        return false;
    }
}

verificarFlask().then(() => {
    const entradas = Object.entries(ASESORAS);
    entradas.forEach(([numero, asesora], index) => {
        if (numero && numero !== 'undefined') {
            setTimeout(() => {
                console.log(`⏳ Iniciando cliente para ${asesora}...`);
                crearCliente(numero, asesora);
            }, index * 10000); // 10 segundos de diferencia
        } else {
            console.error(`❌ Número no configurado para ${asesora}`);
        }
    });
});

// ── MANEJO DE SEÑALES ─────────────────────────────────────────────────────────
process.on('SIGINT', async () => {
    console.log('\n👋 Cerrando sesiones...');
    if (gcInterval) clearInterval(gcInterval);
    server.close(() => {
        console.log('✅ Servidor HTTP cerrado');
        process.exit(0);
    });
});

process.on('SIGTERM', async () => {
    console.log('\n⚠️ Recibido SIGTERM, cerrando...');
    if (gcInterval) clearInterval(gcInterval);
    server.close(() => {
        console.log('✅ Servidor HTTP cerrado');
        process.exit(0);
    });
});

process.on('uncaughtException', (err) => {
    console.error('❌ Error no capturado:', err.message);
});

process.on('unhandledRejection', (err) => {
    console.error('❌ Promesa rechazada:', err.message);
});
