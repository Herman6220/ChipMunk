import { file } from "bun";
import crypto from "crypto";
import dgram from "dgram";
import * as bencode from "./bencode";
import { BLOCK_SIZE, PROTOCOL_ID, PROTOCOL_STRING } from "./constants";
import { download, verifyPiece } from "./src/download";
import * as fs from "node:fs";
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

type BlockKey = string;


const torrentFile = file("./test.torrent");

const bytes = new Uint8Array(await torrentFile.arrayBuffer());
export const decoded = bencode.decode(bytes);

console.log(decoded.info["piece length"] * (decoded.info.pieces.length / 20));
console.log((decoded.info.pieces.length / 20));

export const pieceQueue = new Queue<IQueueElement>();
export const requestedBlocks = new Set<BlockKey>();

function fillQueue() {
    const numPieces = decoded.info.pieces.length / 20;
    const pieceLen = decoded.info["piece length"];
    const numBlocks = pieceLen / BLOCK_SIZE;

    for (let i = 0; i < numPieces; i++) {
        for (let j = 0; j < numBlocks; j++) {
            pieceQueue.push({
                pieceIndex: i,
                begin: j * BLOCK_SIZE,
                length: BLOCK_SIZE,
            })
        }
    }
}

fillQueue();

interface IBlocksDownloaded {
    blocks: boolean[],
    verified: boolean,
}

// const blocksDownloaded: IBlocksDownloaded = {
//     blocks: Array(decoded.info["piece length"] / BLOCK_SIZE).fill(false),
//     verified: false,
// }
// export const piecesDownloaded: IBlocksDownloaded[] = Array(decoded.info.pieces.length / 20).fill(blocksDownloaded);
export const piecesDownloaded: IBlocksDownloaded[] = Array.from({length: decoded.info.pieces.length / 20}, () => ({
    blocks: Array(decoded.info["piece length"] / BLOCK_SIZE).fill(false),
    verified: false,
}));
// console.log(piecesArray);
// export const isDone = piecesBoolArray.every(block => block.every(i => i));
const files: IFile[] = []
const torrentFiles = decoded.info.files;
let offset = 0;

for (let i = 0; i < torrentFiles.length; i++) {
    let fd: number;
    const filePath = `./src/downloads/${torrentFiles[i].path[0]}`;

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
console.log(files);

const infoBytes = bencode.encode(decoded.info);
// console.log("Info:", decoded.info);
const infoHash = crypto.createHash("sha1").update(infoBytes).digest();

const decodedAnnounceUrl = new URL(decoded.announce);
// console.log(decoded);
const decodedAnnounceUrlList: URL[] = decoded["announce-list"].flat().map((prev: string) => new URL(prev));
const announceUrlList: URL[] = [decodedAnnounceUrl, ...decodedAnnounceUrlList];
// console.log(announceUrlList);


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
    // const peerId = crypto.randomBytes(20);

    buf.writeUInt8(PROTOCOL_STRING.length, 0); // 1 byte
    buf.write(PROTOCOL_STRING, 1); // 19 bytes
    // reserved bytes - 8 bytes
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

function genAnnounceRequest() {
    // console.log(infoHash);

    const left: bigint = BigInt(decoded.info.files.reduce((sum: any, file: any) => sum + file.length, 0));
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
    clearInterval(findingUrlInterval);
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
            console.log(connectionId);

            server.send(genAnnounceRequest(), parseInt(currentAnnounceUrl.port), currentAnnounceUrl.hostname, () => {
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

            console.log(peers);
            if (peers.length > 0) {
                peers.map((peer) => {
                    download(files, peer);
                })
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

const findingUrlInterval = setInterval(() => {
    currentAnnounceUrl = announceUrlList[++currentAnnounceUrlIndex];
    if (currentAnnounceUrl) {
        transactionId = crypto.randomBytes(4).readUInt32BE(0);
        server.send(genConnectionRequest(transactionId), parseInt(currentAnnounceUrl.port), currentAnnounceUrl.hostname, () => {
            console.log("Sent connection request.");
            console.log(currentAnnounceUrl.hostname);
            console.log(currentAnnounceUrl.port);
        })
    } else if (currentAnnounceUrlIndex >= announceUrlList.length) {
        clearInterval(findingUrlInterval);
        console.log("No working URL");
        return;
    } else {
        console.log("Invalid announce url, trying next...");
    }
}, 1000)



// verifyPiece(13, files);