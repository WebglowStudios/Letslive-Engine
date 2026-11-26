import mongoose from 'mongoose';
import Operation from '../models/Operation.js';
import Enquiry from '../models/Enquiry.js';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

async function backfillAssignedTo() {
  try {
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/letslivetours');
    console.log('Connected to MongoDB');
    
    // Enforce model registration
    console.log(`Loaded models: ${Enquiry.modelName}, ${Operation.modelName}`);

    // Find all operations that don't have a salesperson or where it's null
    const allOps = await Operation.find({
      $or: [{ salesperson: { $exists: false } }, { salesperson: null }],
    }).populate('enquiry');

    let updatedCount = 0;

    for (const op of allOps) {
      if (op.enquiry && (op.enquiry as any).assignedTo) {
        op.salesperson = (op.enquiry as any).assignedTo;
        await op.save();
        updatedCount++;
        console.log(`Updated Operation ${op.operationId} to inherit salesperson from Enquiry`);
      }
    }
    
    console.log(`Done! Updated ${updatedCount} operations.`);
    process.exit(0);
  } catch (error) {
    console.error('Migration failed:', error);
    process.exit(1);
  }
}

backfillAssignedTo();
