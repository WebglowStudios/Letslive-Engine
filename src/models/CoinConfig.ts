import mongoose, { Schema, Document, Model } from 'mongoose';

export interface ICoinConfig extends Document {
  key: string;
  defaultValidityMonths: 12 | 18 | 24;
  whatsappAlertDaysBefore: 7 | 15 | 30;
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const coinConfigSchema = new Schema<ICoinConfig>(
  {
    key: { type: String, default: 'global', unique: true },
    defaultValidityMonths: { type: Number, enum: [12, 18, 24], default: 18 },
    whatsappAlertDaysBefore: { type: Number, enum: [7, 15, 30], default: 30 },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

const CoinConfig: Model<ICoinConfig> = mongoose.model<ICoinConfig>('CoinConfig', coinConfigSchema);
export default CoinConfig;
