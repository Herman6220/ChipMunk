import { file } from "bun";
import crypto from "crypto";
import dgram from "dgram";
import * as bencode from "./bencode";
import { BLOCK_SIZE, PROTOCOL_ID, PROTOCOL_STRING } from "./constants";
import { download, verifyPiece } from "./src/download";
import * as fs from "node:fs";
import { mkdir } from "node:fs/promises";
import { Queue } from "./src/queue";

interface IPeer {
    ip: string;
    port: number;
}

interface IFile {
    offset: number;
    size: number;
    name: string;
    file: number;
}

interface IQueueElement {
    pieceIndex: number;
    begin: number;
    length: number;
}

interface IBlocksDownloaded {
    blocks: boolean[],
    verified: boolean,
}

type BlockKey = string;

const magnetLink = "magnet:?xt=urn:btih:c9e15763f722f23e98a29decdfae341b98d53056&dn=Cosmos+Laundromat&tr=udp%3A%2F%2Fexplodie.org%3A6969&tr=udp%3A%2F%2Ftracker.coppersurfer.tk%3A6969&tr=udp%3A%2F%2Ftracker.empire-js.us%3A1337&tr=udp%3A%2F%2Ftracker.leechers-paradise.org%3A6969&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337&tr=wss%3A%2F%2Ftracker.btorrent.xyz&tr=wss%3A%2F%2Ftracker.fastcast.nz&tr=wss%3A%2F%2Ftracker.openwebtorrent.com&ws=https%3A%2F%2Fwebtorrent.io%2Ftorrents%2F&xs=https%3A%2F%2Fwebtorrent.io%2Ftorrents%2Fcosmos-laundromat.torrent";

const magnetLinkUrl = new URL(magnetLink);

// console.log(magnetLinkUrl);

const torrentFile = file("./test-folder.torrent");

const bytes = new Uint8Array(await torrentFile.arrayBuffer());
const decoded = bencode.decode(bytes);

const isMagnetLink = true;

const torrent: URL | bencode.decodedOutput = isMagnetLink ? magnetLinkUrl : decoded;


// console.log(decoded);

// console.log(decoded.info["piece length"] * (decoded.info.pieces.length / 20));
// console.log((decoded.info.pieces.length / 20));

export const pieceQueue = new Queue<IQueueElement>();
export const requestedBlocks = new Set<BlockKey>();

export const files: IFile[] = [];

export async function openFiles(decoded: any) {
    let torrentFiles = decoded.info.files;
    // console.log(torrentFiles);

    if (torrentFiles) {
        let offset = 0;

        for (let i = 0; i < torrentFiles.length; i++) {
            let fd: number;

            let fileDir = "./src/downloads/";
            fileDir += torrentFiles[i].path.slice(0, -1).join("/");

            await mkdir(fileDir, { recursive: true });

            const filePath = `${fileDir}/${torrentFiles[i].path.at(-1)}`;
            console.log("filepath", filePath);

            try {
                fd = fs.openSync(filePath, "r+");
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                    throw error;
                }

                fd = fs.openSync(filePath, "w+");
            }

            files.push({
                offset: offset,
                size: torrentFiles[i].length,
                name: torrentFiles[i].path[0],
                file: fd,
            })
            offset += torrentFiles[i].length;
        }
    } else {
        const fileName = decoded.info.name;
        const fileSize = decoded.info.length;
        const filePath = `./src/downloads/${fileName}`;
        let fd: number;

        try {
            fd = fs.openSync(filePath, "r+");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                throw error;
            }

            fd = fs.openSync(filePath, "w+");
        }

        files.push({
            offset: 0,
            size: fileSize,
            name: fileName,
            file: fd
        })
    }

    console.log(files);
}

export function fillQueue(decoded: any) {
    const numPieces = decoded.info.pieces.length / 20;
    const pieceLen = decoded.info["piece length"];
    const totalLength = files.reduce((sum, file) => sum + file.size, 0);

    for (let i = 0; i < numPieces; i++) {
        const numBlocks = Math.ceil(Math.min(pieceLen, totalLength - (pieceLen * i)) / BLOCK_SIZE);
        for (let j = 0; j < numBlocks; j++) {
            const blockLen = Math.min(BLOCK_SIZE, totalLength - (pieceLen * i) - (BLOCK_SIZE * j));
            // console.log(blockLen);
            pieceQueue.push({
                pieceIndex: i,
                begin: j * BLOCK_SIZE,
                length: blockLen,
            })
        }
    }

    console.log("filled queue, is still empty:", !pieceQueue.empty());
}

if (!(torrent instanceof URL)) {
    await openFiles(torrent.output);
    fillQueue(torrent.output);
}

let foundWorkingUrl = false;
let findingUrlTimeout: NodeJS.Timeout;

export let piecesDownloaded: IBlocksDownloaded[] = (torrent instanceof URL)
    ? []
    : Array.from({ length: torrent.output.info.pieces.length / 20 }, () => ({
        blocks: Array(torrent.output.info["piece length"] / BLOCK_SIZE).fill(false),
        verified: false,
    }));

export function initializePiecesDownloaded(decoded: any) {
    piecesDownloaded = Array.from({ length: decoded.info.pieces.length / 20 }, () => ({
        blocks: Array(decoded.info["piece length"] / BLOCK_SIZE).fill(false),
        verified: false,
    }));
}

export const infoHash = isMagnetLink
    ? Buffer.from(magnetLinkUrl.searchParams.get("xt")?.split(":").at(-1) ?? "", "hex")
    : crypto.createHash("sha1").update(bencode.encode(decoded.output.info)).digest();

const decodedAnnounceUrl = isMagnetLink
    ? new URL(magnetLinkUrl.searchParams.getAll("tr")?.at(0) ?? "")
    : new URL(decoded.output.announce);

// console.log(decoded);
let decodedAnnounceUrlList: URL[] = [];

function makeDecodedAnnounceUrlList() {
    const announceList = isMagnetLink
        ? magnetLinkUrl.searchParams.getAll("tr")
        : decoded.output["announce-list"];

    if (announceList) {
        decodedAnnounceUrlList = announceList.map((u: any) => new URL(u));
        // .flat().map((prev: string) => new URL(prev));
    }
}

makeDecodedAnnounceUrlList();

const announceUrlList: URL[] = [decodedAnnounceUrl, ...decodedAnnounceUrlList];
console.log("announceUrlList:", announceUrlList);


const PORT = 41234;
let transactionId: number;
const key = crypto.randomBytes(4).readUInt32BE(0);
let connectionId: bigint;

const genPeerId = () => {
    const prefix = "-CM1000-";
    const chars = "abcdefghijklmnopqrstuvwxyz0123456789";

    let id = prefix;
    for (let i = 0; i < 12; i++) {
        id += chars[Math.floor(Math.random() * chars.length)];
    }
    return id;
}

const peerId = Buffer.from(genPeerId());

export function genHandshakeRequest() {
    const bufLen = 49 + PROTOCOL_STRING.length;
    const buf = Buffer.alloc(bufLen);

    buf.writeUInt8(PROTOCOL_STRING.length, 0); // 1 byte
    buf.write(PROTOCOL_STRING, 1); // 19 bytes

    // reserved bytes - 8 bytes
    // setting reserved[5] - to support extension 
    buf[25] |= 0x10;

    infoHash.copy(buf, 28);
    peerId.copy(buf, 48);

    return buf;
}

function genConnectionRequest(tId: number) {
    const buf = Buffer.alloc(16);
    buf.writeBigUInt64BE(PROTOCOL_ID, 0);
    buf.writeUInt32BE(0, 8); // announce   0 // 0: connect
    buf.writeUInt32BE(tId, 12); // tId = transactionId
    return buf;
}

function genAnnounceRequest(files: IFile[] | null) {
    // console.log(infoHash);
    const left = files ? BigInt(files.reduce((sum, file) => sum + file.size, 0)) : BigInt(1);
    console.log("Left: ", left);

    const buf = Buffer.alloc(98);
    buf.writeBigUInt64BE(connectionId, 0); // connection
    buf.writeUint32BE(1, 8); // action   1 // 1: announce 
    buf.writeUint32BE(transactionId, 12);
    infoHash.copy(buf, 16);
    peerId.copy(buf, 36);
    buf.writeBigUInt64BE(0n, 56); // downloaded
    buf.writeBigUInt64BE(left, 64); // left
    buf.writeBigUInt64BE(0n, 72); // uploaded
    buf.writeUInt32BE(0, 80); // event   0 // 0: none; 1: completed; 2: started; 3: stopped
    buf.writeUInt32BE(0, 84); // IP address   0 // default
    buf.writeUint32BE(key, 88);
    buf.writeInt32BE(-1, 92); // num_want   -1 // default
    buf.writeUint16BE(PORT, 96);

    return buf;
}

const server = dgram.createSocket("udp4");
server.bind(PORT);

server.on('error', (err) => {
    console.error(`server error:\n${err.stack}`);
    server.close();
});

server.on('message', (msg, rinfo) => {
    // clearInterval(findingUrlInterval);
    if (findingUrlTimeout) {
        clearTimeout(findingUrlTimeout);
    }
    foundWorkingUrl = true;
    console.log(`Found working url: ${currentAnnounceUrl}`);
    console.log(`server got: ${msg} of length ${msg.length} from ${rinfo.address}:${rinfo.port}`);

    const action = msg.readUint32BE(0);
    const trnscId = msg.readUint32BE(4);

    if (trnscId !== transactionId) return;

    switch (action) {
        case 0:
            if (msg.length < 16) break;
            const connId = msg.readBigUInt64BE(8);
            connectionId = connId;
            console.log("connId:", connectionId);

            server.send(genAnnounceRequest(null), parseInt(currentAnnounceUrl.port), currentAnnounceUrl.hostname, () => {
                console.log("Sent announce request.");
                console.log(currentAnnounceUrl.hostname);
                console.log(currentAnnounceUrl.port);
            })

            break;
        case 1:
            if (msg.length < 20) break;


            const interval = msg.readUint32BE(8);
            const leechers = msg.readUint32BE(12);
            const seeders = msg.readUint32BE(16);

            console.log(interval, leechers, seeders);

            const peers: IPeer[] = [];

            for (let offset = 20; offset + 6 <= msg.length; offset += 6) {
                // const peerIpAdd = msg.readUint32BE(offset);
                const peerIpAdd = [
                    msg[offset],
                    msg[offset + 1],
                    msg[offset + 2],
                    msg[offset + 3]
                ].join(".");
                const peerTcpPort = msg.readUint16BE(offset + 4);

                peers.push({ ip: peerIpAdd, port: peerTcpPort });
            }

            console.log("peers:", peers);

            if (peers.length > 0) {
                peers.map((peer) => {
                    download(torrent, peer);
                })
            } else {
                findingUrlInterval();
            }

            break;
    }
});

server.on('listening', () => {
    const address = server.address();
    console.log(`server listening ${address.address}:${address.port}`);
});

let currentAnnounceUrlIndex = -1;
let currentAnnounceUrl: URL;

function encodeBuffer(buffer: Buffer): string {
    return Array.from(buffer)
        .map((byte) => `%${byte.toString(16).padStart(2, "0")}`)
        .join("");
}

async function handleHttpUrl(httpUrl: URL, files: IFile[] | null) {
    try {
        const left = files ? files.reduce((sum, file) => sum + file.size, 0) : 1;
        console.log("Files:", files);
        console.log("Left:", left);
        console.log("infoHash:", infoHash);
        const fullAnnounceUrl = `${httpUrl}?info_hash=${encodeBuffer(infoHash)}&peer_id=${peerId}&port=${PORT}&uploaded=0&downloaded=0&left=${left}`;
        const res = await fetch(fullAnnounceUrl);

        if (!res.ok) {
            console.log("Some error occurred:", res.status);
        }

        console.log(res);
        const data = await res.arrayBuffer();

        const dataBuf = new Uint8Array(data);

        const decodedResp = bencode.decode(dataBuf);

        if (decodedResp.output.peers) {
            decodedResp.output.peers.map((peer: any) => download(torrent, {
                ip: peer.ip,
                port: peer.port
            }));
            // clearInterval(findingUrlInterval);
            if (findingUrlTimeout) {
                clearTimeout(findingUrlTimeout);
            }
            foundWorkingUrl = true;
        }

    } catch (error) {
        console.log("Some unknown error occurred:", error);
    }
}

async function findingUrlInterval() {
    currentAnnounceUrl = announceUrlList[++currentAnnounceUrlIndex];
    if (currentAnnounceUrl) {
        if (currentAnnounceUrl.protocol === "udp:") {
            transactionId = crypto.randomBytes(4).readUInt32BE(0);
            server.send(genConnectionRequest(transactionId), parseInt(currentAnnounceUrl.port), currentAnnounceUrl.hostname, () => {
                console.log("Sent connection request.");
                console.log(currentAnnounceUrl.hostname);
                console.log(currentAnnounceUrl.port);
            })
        } else if (currentAnnounceUrl.protocol === "http:" || currentAnnounceUrl.protocol === "https:") {
            await handleHttpUrl(currentAnnounceUrl, null);
        }
    } else if (currentAnnounceUrlIndex >= announceUrlList.length) {

        console.log("No working URL");
        return;
    } else {
        console.log("Invalid announce url, trying next...");
    }

    if (!foundWorkingUrl) {
        findingUrlTimeout = setTimeout(findingUrlInterval, 2000);
    }
}

findingUrlInterval();


// verifyPiece(13, files);



// magnet:?xt=urn:btih:c9e15763f722f23e98a29decdfae341b98d53056&dn=Cosmos+Laundromat&tr=udp%3A%2F%2Fexplodie.org%3A6969&tr=udp%3A%2F%2Ftracker.coppersurfer.tk%3A6969&tr=udp%3A%2F%2Ftracker.empire-js.us%3A1337&tr=udp%3A%2F%2Ftracker.leechers-paradise.org%3A6969&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337&tr=wss%3A%2F%2Ftracker.btorrent.xyz&tr=wss%3A%2F%2Ftracker.fastcast.nz&tr=wss%3A%2F%2Ftracker.openwebtorrent.com&ws=https%3A%2F%2Fwebtorrent.io%2Ftorrents%2F&xs=https%3A%2F%2Fwebtorrent.io%2Ftorrents%2Fcosmos-laundromat.torrent