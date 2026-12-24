'use strict';

const mongoose = require('mongoose');

const CONNECTION_OPTIONS = {

  serverSelectionTimeoutMS: 10000,
  socketTimeoutMS: 45000,
  maxPoolSize: Number(process.env.MONGO_MAX_POOL_SIZE) || 30,
  minPoolSize: Number(process.env.MONGO_MIN_POOL_SIZE) || 2,
  waitQueueTimeoutMS: 10000,
  heartbeatFrequencyMS: 10000,
  retryWrites: true,
  retryReads: true,
  connectTimeoutMS: 10000
};

mongoose.set('strictQuery', true);

mongoose.set('bufferCommands', true);

let connectionPromise = null;
let isDisconnecting = false;

async function connectMongo() {
  const uri = process.env.MONGODB_URI;

  if (!uri || !uri.trim()) {
    throw new Error(
      'MONGODB_URI is not configured.\n' +
      'Add your MongoDB connection string to your .env file.'
    );
  }

  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  if (connectionPromise) {
    return connectionPromise;
  }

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

module.exports = {
  connectMongo,
  disconnectMongo,
  isConnected,
  isConnecting,
  getConnectionState,
  mongoose
};