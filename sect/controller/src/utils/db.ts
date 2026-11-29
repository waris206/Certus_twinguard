import mongoose from 'mongoose';

export const connectDB = async () => {
  try {
    const uri = process.env.MONGO_URI;

    if (!uri) {
      throw new Error('MONGO_URI is not set in environment');
    }

    // Reuse existing connection if already established
    if (mongoose.connection.readyState === 1) {
      return;
    }

    const conn = await mongoose.connect(uri);

    console.log(`MongoDB Connected: ${conn.connection.host}`);
  } catch (error) {
    console.error('Error connecting to MongoDB in connectDB:', error);
    throw error;
  }
};