'use strict';

const mongoose = require('mongoose');

/* =====================================================
   MONGODB PERFORMANCE CONFIGURATION
===================================================== */

const CONNECTION_OPTIONS = {
  // Connection timeout
  serverSelectionTimeoutMS: 10000,

  // Socket timeout
  socketTimeoutMS: 45000,

  // Connection pool
  maxPoolSize: Number(process.env.MONGO_MAX_POOL_SIZE) || 30,
  minPoolSize: Number(process.env.MONGO_MIN_POOL_SIZE) || 2,

  // Prevent connections waiting too long for a pool slot
  waitQueueTimeoutMS: 10000,

  // Maintain healthy connections
  heartbeatFrequencyMS: 10000,

  // Retry support
  retryWrites: true,
  retryReads: true,

  // Faster connection monitoring
  connectTimeoutMS: 10000
};

/* =====================================================
   MONGOOSE CONFIGURATION
===================================================== */

mongoose.set('strictQuery', true);

mongoose.set('bufferCommands', true);

/* =====================================================
   CONNECTION STATE
===================================================== */

let connectionPromise = null;
let isDisconnecting = false;

/* =====================================================
   CONNECT TO MONGODB
===================================================== */

async function connectMongo() {
  const uri = process.env.MONGODB_URI;

  if (!uri || !uri.trim()) {
    throw new Error(
      'MONGODB_URI is not configured.\n' +
      'Add your MongoDB connection string to your .env file.'
    );
  }

  // Already connected.
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  // Avoid duplicate simultaneous connection attempts.
  if (connectionPromise) {
    return connectionPromise;
  }

  // Avoid connecting while disconnecting.
  if (mongoose.connection.readyState === 3 || isDisconnecting) {
    throw new Error(
      'MongoDB is currently disconnecting. Try connecting again shortly.'
    );
  }

  connectionPromise = mongoose
    .connect(uri, CONNECTION_OPTIONS)
    .then(() => {
      console.log(
        `[MONGODB] Connected successfully to database: ${mongoose.connection.name}`
      );

      return mongoose.connection;
    })
    .catch(error => {
      console.error(
        '[MONGODB] Connection failed:',
        error.message
      );

      throw error;
    })
    .finally(() => {
      connectionPromise = null;
    });

  return connectionPromise;
}

/* =====================================================
   DISCONNECT FROM MONGODB
===================================================== */

async function disconnectMongo() {
  if (mongoose.connection.readyState === 0) {
    return;
  }

  if (isDisconnecting) {
    return;
  }

  isDisconnecting = true;

  try {
    await mongoose.disconnect();

    console.log(
      '[MONGODB] Disconnected successfully.'
    );

  } catch (error) {
    console.error(
      '[MONGODB] Disconnect failed:',
      error.message
    );

    throw error;

  } finally {
    isDisconnecting = false;
  }
}

/* =====================================================
   CONNECTION STATUS
===================================================== */

function isConnected() {
  return mongoose.connection.readyState === 1;
}

function isConnecting() {
  return mongoose.connection.readyState === 2;
}

function getConnectionState() {
  const states = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting'
  };

  return states[mongoose.connection.readyState] || 'unknown';
}

/* =====================================================
   CONNECTION MONITORING
===================================================== */

mongoose.connection.on('connected', () => {
  console.log(
    '[MONGODB] Connection established.'
  );
});

mongoose.connection.on('disconnected', () => {
  console.warn(
    '[MONGODB] Connection lost. Mongoose will manage reconnection.'
  );
});

mongoose.connection.on('reconnected', () => {
  console.log(
    '[MONGODB] Connection restored.'
  );
});

mongoose.connection.on('error', error => {
  console.error(
    '[MONGODB] Database error:',
    error.message
  );
});

/* =====================================================
   CONNECTION POOL MONITORING
===================================================== */

mongoose.connection.on('fullsetup', () => {
  console.log(
    '[MONGODB] Replica set connection established.'
  );
});

mongoose.connection.on('close', () => {
  console.warn(
    '[MONGODB] Connection closed.'
  );
});

/* =====================================================
   EXPORTS
===================================================== */

module.exports = {
  connectMongo,
  disconnectMongo,
  isConnected,
  isConnecting,
  getConnectionState,
  mongoose
};