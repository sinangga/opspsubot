require('dotenv').config();

const TelegramBot = require('node-telegram-bot-api');
const axios = require('axios');
const schedule = require('node-schedule');
const fs = require('fs');
const qs = require('qs');

const TOKEN = process.env.BOT_TOKEN;
const PIN = process.env.BOT_PIN || '1234'; // Default PIN

const URL =
'http://172.19.0.202/cgi-bin/cmcgi/cmss_web_input.process.pl';

const REALTIME_URL = 'http://172.22.64.250:3127';
const REALTIME_USER = 'admin';
const REALTIME_PASS = 'admin';

const ALLOWED_USERNAMES = [
    'neptruesun'
];

const bot = new TelegramBot(TOKEN, { polling: true });

let schedules = [];
let history = [];
let jobs = {};
let sessions = {};
let messageHistory = {};

// ================= TRACKING =================
function addToHistory(chatId, messageId) {
    if (!messageHistory[chatId]) messageHistory[chatId] = [];
    messageHistory[chatId].push(messageId);
}

const _sendMessage = bot.sendMessage.bind(bot);
bot.sendMessage = async (chatId, text, options) => {
    const msg = await _sendMessage(chatId, text, options);
    if (msg) addToHistory(chatId, msg.message_id);
    return msg;
};

const _editMessageText = bot.editMessageText.bind(bot);
bot.editMessageText = async (text, options) => {
    const msg = await _editMessageText(text, options);
    if (msg && typeof msg === 'object') addToHistory(options.chat_id, msg.message_id);
    return msg;
};

// ================= STORAGE =================
function saveSchedules() {
    fs.writeFileSync(
        'schedules.json',
        JSON.stringify(schedules, null, 2)
    );
}

function loadSchedules() {
    if (!fs.existsSync('schedules.json')) {
        saveSchedules();
    }
    schedules = JSON.parse(fs.readFileSync('schedules.json'));
}

function saveHistoryLog() {
    fs.writeFileSync(
        'history.json',
        JSON.stringify(history, null, 2)
    );
}

function loadHistoryLog() {
    if (!fs.existsSync('history.json')) {
        fs.writeFileSync('history.json', '[]');
    }
    history = JSON.parse(fs.readFileSync('history.json'));
}

// ================= AUTH =================
function isAllowed(msg) {
    const from = msg.from || msg;
    return ALLOWED_USERNAMES.includes(from.username);
}

// ================= AUTH =================
async function sendMetar(message) {
    try {
        const data = qs.stringify({ message });

        await axios.post(
            URL,
            data,
            {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                }
            }
        );

        return true;
    } catch (err) {
        console.log(err.message);
        return false;
    }
}

// ================= SCHEDULER =================
function registerSchedule(item) {

    const job = schedule.scheduleJob(
        {
            hour: item.hour,
            minute: item.minute,
            tz: 'Etc/UTC'
        },

        async () => {
            const success = await sendMetar(item.message);
            
            if (success) {
                // RECORD TO HISTORY
                history.push({
                    id: item.id,
                    message: item.message,
                    sender: item.createdBy || 'SYSTEM',
                    timestamp: new Date().toISOString(),
                    type: 'AUTO'
                });
                saveHistoryLog();

                // SUCCESS: DELETE FROM SCHEDULES
                schedules = schedules.filter(x => x.id !== item.id);
                if (jobs[item.id]) {
                    jobs[item.id].cancel();
                    delete jobs[item.id];
                }
                saveSchedules();

                bot.sendMessage(
                    item.chatId,
                    `✅ AUTO SENT & DELETED\nID: ${item.id}`
                );
            } else {
                // ... (rest of failure logic)
                const currentItem = schedules.find(x => x.id === item.id);
                if (currentItem) {
                    currentItem.status = 'FAILED';
                    currentItem.lastRun = new Date().toISOString();
                    saveSchedules();
                }

                bot.sendMessage(
                    item.chatId,
                    `🚨 ATTENTION: SCHEDULE FAILED!\nID: ${item.id}\nUTC: ${String(item.hour).padStart(2,'0')}:${String(item.minute).padStart(2,'0')}\n\nPlease check the server connection.`,
                    {
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: '🔄 Retry Now', callback_data: `retry_${item.id}` }],
                                [{ text: '🏠 Back to Home', callback_data: 'back_home' }]
                            ]
                        }
                    }
                );
            }
        }
    );

    jobs[item.id] = job;
}

// ... (cleanup and load functions)

loadHistoryLog();
loadSchedules();

for (const item of schedules) {
    registerSchedule(item);
}

// ================= REALTIME DATA =================
async function fetchRealtimeData() {
    try {
        // 1. Login
        const loginRes = await axios.post(`${REALTIME_URL}/api/login`, {
            username: REALTIME_USER,
            password: REALTIME_PASS
        });
        const token = loginRes.data.data.accessToken;

        // 2. Get latest record
        const dataRes = await axios.get(`${REALTIME_URL}/api/code`, {
            headers: { 'Authorization': `Bearer ${token}` }
        });

        if (dataRes.data && dataRes.data.data && dataRes.data.data.length > 0) {
            const latest = dataRes.data.data[0];
            const raw = latest.raw_data;

            let text = '📊 **REALTIME DATA SENSOR**\n';
            text += `\n**METAR:**\n\`${latest.metar_text}\`\n`;
            text += `\n**Station:** ${raw.icao_id}`;
            text += `\n**Temp:** ${raw.temperature.toFixed(1)}°C`;
            text += `\n**Dewpoint:** ${raw.dewpoint.toFixed(1)}°C`;
            text += `\n**Humidity:** ${Math.round(raw.humidity)}%`;
            text += `\n**Wind:** ${raw.wind_dir}° / ${raw.wind_speed.toFixed(1)} KT`;
            text += `\n**Pressure:** QNH ${Math.round(raw.qnh)} / QFE ${Math.round(raw.qfe)} hPa`;
            text += `\n\n**Last Update:**\n${new Date(latest.timestamp).toLocaleString('en-GB', {timeZone: 'UTC'})} UTC`;

            return text;
        }
        return '⚠️ No data found on server.';
    } catch (err) {
        console.log('FETCH ERROR:', err.message);
        return '❌ Error fetching realtime data.';
    }
}

// ================= MENUS =================
function mainMenu() {
    return {
        reply_markup: {
            inline_keyboard: [
                [{ text: '📊 Realtime Data', callback_data: 'view_realtime' }],
                [{ text: '📤 Send Now', callback_data: 'send_now' }],
                [{ text: '⏰ Scheduler', callback_data: 'scheduler' }],
                [{ text: '📋 Active Schedule', callback_data: 'active_schedule' }],
                [{ text: '📜 History', callback_data: 'view_history' }],
                [{ text: '🧹 Clear Chat', callback_data: 'clear_chat' }],
                [{ text: '❌ Close', callback_data: 'close' }]
            ]
        }
    };
}

function hourPicker() {
    const keyboard = [];
    for (let i = 0; i < 24; i += 4) {
        const row = [];
        for (let j = 0; j < 4; j++) {
            const h = i + j;
            const label = String(h).padStart(2, '0');
            row.push({ text: label, callback_data: `set_h_${h}` });
        }
        keyboard.push(row);
    }
    keyboard.push([
        { text: '❌ Cancel', callback_data: 'cancel' },
        { text: '🏠 Back to Home', callback_data: 'back_home' }
    ]);
    return { reply_markup: { inline_keyboard: keyboard } };
}

function minutePicker() {
    return {
        reply_markup: {
            inline_keyboard: [
                [
                    { text: '00', callback_data: 'set_m_0' },
                    { text: '30', callback_data: 'set_m_30' }
                ],
                [
                    { text: '❌ Cancel', callback_data: 'cancel' },
                    { text: '🏠 Back to Home', callback_data: 'back_home' }
                ]
            ]
        }
    };
}

function cancelMenu() {
    return {
        reply_markup: {
            inline_keyboard: [
                [
                    { text: '❌ Cancel', callback_data: 'cancel' },
                    { text: '🏠 Back to Home', callback_data: 'back_home' }
                ]
            ]
        }
    };
}

function backHomeMenu() {
    return {
        reply_markup: {
            inline_keyboard: [
                [{ text: '🏠 Back to Home', callback_data: 'back_home' }]
            ]
        }
    };
}

// ================= START =================
bot.onText(/\/start/, (msg) => {

    if (!isAllowed(msg)) {
        bot.sendMessage(msg.chat.id, 'Unauthorized');
        return;
    }

    bot.sendMessage(
        msg.chat.id,
        'METAR CONTROL PANEL',
        mainMenu()
    );
});

// ================= CALLBACK MENU =================
bot.on('callback_query', async (query) => {

    if (!isAllowed(query)) return;

    const chatId = query.message.chat.id;
    const data = query.data;

    // -------- VIEW REALTIME --------
    if (data === 'view_realtime') {
        bot.sendMessage(chatId, '⏳ Fetching realtime data...');
        const realtimeText = await fetchRealtimeData();
        bot.sendMessage(chatId, realtimeText, {
            parse_mode: 'Markdown',
            ...backHomeMenu()
        });
    }

    // -------- SEND NOW --------
    else if (data === 'send_now') {
        sessions[chatId] = { mode: 'verify_pin', nextMode: 'send_now' };
        bot.sendMessage(chatId, '🔐 Enter PIN to proceed:', cancelMenu());
    }

    // -------- SCHEDULER --------
    else if (data === 'scheduler') {
        sessions[chatId] = { mode: 'verify_pin', nextMode: 'scheduler' };
        bot.sendMessage(chatId, '🔐 Enter PIN to proceed:', cancelMenu());
    }

    // -------- SET HOUR --------
    else if (data.startsWith('set_h_')) {
        const h = Number(data.split('_')[2]);
        sessions[chatId].hour = h;
        sessions[chatId].mode = 'minute';
        bot.editMessageText('Select UTC Minute:', {
            chat_id: chatId,
            message_id: query.message.message_id,
            reply_markup: minutePicker().reply_markup
        });
    }

    // -------- SET MINUTE --------
    else if (data.startsWith('set_m_')) {
        const m = Number(data.split('_')[2]);
        sessions[chatId].minute = m;
        sessions[chatId].mode = 'message';
        bot.editMessageText(`Time Set: ${String(sessions[chatId].hour).padStart(2,'0')}:${String(m).padStart(2,'0')} UTC\n\nNow send FULL METAR message:`, {
            chat_id: chatId,
            message_id: query.message.message_id,
            reply_markup: cancelMenu().reply_markup
        });
    }

    // -------- RETRY --------
    else if (data.startsWith('retry_')) {
        const id = Number(data.split('_')[1]);
        const item = schedules.find(x => x.id === id);
        
        if (item) {
            bot.sendMessage(chatId, `🔄 Retrying ID: ${id}...`);
            const success = await sendMetar(item.message);
            
            if (success) {
                // RECORD TO HISTORY
                history.push({
                    id: item.id,
                    message: item.message,
                    sender: query.from.username || query.from.first_name,
                    timestamp: new Date().toISOString(),
                    type: 'RETRY'
                });
                saveHistoryLog();

                // SUCCESS: DELETE FROM SCHEDULES
                schedules = schedules.filter(x => x.id !== item.id);
                if (jobs[item.id]) {
                    jobs[item.id].cancel();
                    delete jobs[item.id];
                }
                saveSchedules();

                bot.sendMessage(chatId, `✅ RETRY SUCCESS\nID: ${id}`, backHomeMenu());
            } else {
                item.status = 'FAILED';
                item.lastRun = new Date().toISOString();
                saveSchedules();
                bot.sendMessage(chatId, `❌ RETRY STILL FAILED\nID: ${id}`, backHomeMenu());
            }
        } else {
            bot.sendMessage(chatId, '❌ Schedule not found.');
        }
    }

    // -------- ACTIVE SCHEDULE --------
    else if (data === 'active_schedule') {

        const userSchedules =
            schedules.filter(x => x.chatId === chatId);

        if (userSchedules.length === 0) {
            bot.sendMessage(chatId, 'No schedules', backHomeMenu());
            return;
        }

        for (const item of userSchedules) {

            const statusInfo = item.status 
                ? `\nSTATUS: ${item.status === 'SUCCESS' ? '✅ SUCCESS' : '❌ FAILED'}\nLAST RUN: ${new Date(item.lastRun).toLocaleString('en-GB', {timeZone: 'UTC'})} UTC`
                : '\nSTATUS: ⏳ PENDING';

            bot.sendMessage(
                chatId,
`
ID: ${item.id}
UTC: ${String(item.hour).padStart(2,'0')}:${String(item.minute).padStart(2,'0')}
${statusInfo}

${item.message}
`,
                {
                    reply_markup: {
                        inline_keyboard: [
                            [
                                { text: '✏ Edit', callback_data: `edit_${item.id}` },
                                { text: '🗑 Delete', callback_data: `delete_${item.id}` }
                            ]
                        ]
                    }
                }
            );
        }

        bot.sendMessage(chatId, '--- End of List ---', backHomeMenu());
    }

    // -------- DELETE --------
    else if (data.startsWith('delete_')) {

        const id = Number(data.split('_')[1]);

        schedules = schedules.filter(x => x.id !== id);

        if (jobs[id]) {
            jobs[id].cancel();
            delete jobs[id];
        }

        saveSchedules();

        bot.sendMessage(chatId, '🗑 Deleted', backHomeMenu());
    }

    // -------- EDIT --------
    else if (data.startsWith('edit_')) {

        const id = Number(data.split('_')[1]);

        sessions[chatId] = {
            mode: 'edit',
            id
        };

        bot.sendMessage(chatId, 'Send NEW METAR message', cancelMenu());
    }

    // -------- CANCEL --------
    else if (data === 'cancel') {
        delete sessions[chatId];
        bot.deleteMessage(chatId, query.message.message_id);
    }

    // -------- CLOSE --------
    else if (data === 'close') {
        bot.deleteMessage(chatId, query.message.message_id);
    }

    // -------- BACK HOME --------
    else if (data === 'back_home') {
        delete sessions[chatId];
        bot.sendMessage(chatId, 'METAR CONTROL PANEL', mainMenu());
    }

    // -------- VIEW HISTORY --------
    else if (data === 'view_history') {
        if (history.length === 0) {
            bot.sendMessage(chatId, 'History empty', backHomeMenu());
            return;
        }

        const recent = history.slice(-10).reverse();
        let text = '📜 RECENT HISTORY (Last 10)\n';
        
        recent.forEach((entry, i) => {
            text += `\n--- #${recent.length - i} ---\n`;
            text += `TIME: ${new Date(entry.timestamp).toLocaleString('en-GB', {timeZone: 'UTC'})} UTC\n`;
            text += `BY: ${entry.sender}\n`;
            text += `TYPE: ${entry.type}\n`;
            text += `\n${entry.message}\n`;
        });

        bot.sendMessage(chatId, text, backHomeMenu());
    }

    // -------- CLEAR CHAT --------
    else if (data === 'clear_chat') {
        const history = messageHistory[chatId] || [];
        for (const msgId of history) {
            try {
                await bot.deleteMessage(chatId, msgId);
            } catch (e) {
                // Ignore errors (already deleted or too old)
            }
        }
        messageHistory[chatId] = [];
        bot.sendMessage(chatId, '🧹 Chat Cleared', mainMenu());
    }
});

// ================= CANCEL COMMAND =================
bot.onText(/\/cancel/, (msg) => {
    if (!isAllowed(msg)) return;
    addToHistory(msg.chat.id, msg.message_id);
    delete sessions[msg.chat.id];
    bot.sendMessage(msg.chat.id, '❌ Operation cancelled', backHomeMenu());
});

// ================= MESSAGE HANDLER =================
bot.on('message', async (msg) => {

    if (!isAllowed(msg)) return;
    addToHistory(msg.chat.id, msg.message_id);
    
    if (!msg.text || msg.text.startsWith('/')) return;

    const chatId = msg.chat.id;
    const session = sessions[chatId];

    if (!session) return;

    // AUTO DELETE USER MESSAGE AFTER PROCESSING
    const deleteUserMsg = () => {
        bot.deleteMessage(chatId, msg.message_id).catch(() => {});
    };

    // -------- VERIFY PIN --------
    if (session.mode === 'verify_pin') {
        deleteUserMsg();
        if (msg.text === PIN) {
            const next = session.nextMode;
            if (next === 'send_now') {
                sessions[chatId] = { mode: 'send_now' };
                bot.sendMessage(chatId, '🔓 PIN Correct. Send FULL METAR message:', cancelMenu());
            } else if (next === 'scheduler') {
                sessions[chatId] = { mode: 'hour' };
                bot.sendMessage(chatId, '🔓 PIN Correct. Select UTC Hour:', hourPicker());
            }
        } else {
            bot.sendMessage(chatId, '❌ Incorrect PIN. Access Denied.', backHomeMenu());
            delete sessions[chatId];
        }
    }

    // -------- SEND NOW --------
    else if (session.mode === 'send_now') {
        deleteUserMsg();
        const success = await sendMetar(msg.text);
        
        if (success) {
            history.push({
                message: msg.text,
                sender: msg.from.username || msg.from.first_name,
                timestamp: new Date().toISOString(),
                type: 'MANUAL'
            });
            saveHistoryLog();
            bot.sendMessage(chatId, '✅ SENT', backHomeMenu());
        } else {
            bot.sendMessage(chatId, '❌ FAILED TO SEND', backHomeMenu());
        }
        
        delete sessions[chatId];
    }

    // -------- CREATE SCHEDULE: HOUR --------
    else if (session.mode === 'hour') {
        deleteUserMsg();
        sessions[chatId].hour = Number(msg.text);
        sessions[chatId].mode = 'minute';
        bot.sendMessage(chatId, 'Send UTC minute', cancelMenu());
    }

    // -------- CREATE SCHEDULE: MINUTE --------
    else if (session.mode === 'minute') {
        deleteUserMsg();
        sessions[chatId].minute = Number(msg.text);
        sessions[chatId].mode = 'message';
        bot.sendMessage(chatId, 'Send FULL METAR message', cancelMenu());
    }

    // -------- CREATE SCHEDULE: MESSAGE --------
    else if (session.mode === 'message') {
        deleteUserMsg();
        const id = Date.now();
        const item = {
            id,
            hour: sessions[chatId].hour,
            minute: sessions[chatId].minute,
            message: msg.text,
            chatId,
            createdBy: msg.from.username || msg.from.first_name
        };
        schedules.push(item);
        saveSchedules();
        registerSchedule(item);
        bot.sendMessage(chatId, `✅ Scheduled ID: ${id}`, backHomeMenu());
        delete sessions[chatId];
    }

    // -------- EDIT MESSAGE --------
    else if (session.mode === 'edit') {
        deleteUserMsg();
        const item = schedules.find(x => x.id === session.id);
        if (item) {
            item.message = msg.text;
            saveSchedules();
            if (jobs[item.id]) {
                jobs[item.id].cancel();
            }
            registerSchedule(item);
            bot.sendMessage(chatId, '✏ Updated', backHomeMenu());
        }
        delete sessions[chatId];
    }
});

console.log('OPSPSU BOT RUNNING');