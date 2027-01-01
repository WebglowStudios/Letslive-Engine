import mongoose, { Schema, Document, Model } from 'mongoose';

export interface ICustomAirline extends Document {
  name: string;
  code: string;
  localImage: string;
  primaryColor: string;
  accentColor: string;
  aliases: string[];
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const CustomAirlineSchema = new Schema<ICustomAirline>(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    code: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      maxlength: 6,
    },
    localImage: {
      type: String,
      default: '',
      trim: true,
    },
    primaryColor: {
      type: String,
      default: '#004d5e',
      trim: true,
    },
    accentColor: {
      type: String,
      default: '#F5A623',
      trim: true,
    },
    aliases: {
      type: [String],
      default: [],
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
  },
  { timestamps: true }
);

CustomAirlineSchema.index({ name: 1 }, { unique: true });

const CustomAirline: Model<ICustomAirline> =
  mongoose.models.CustomAirline ||
  mongoose.model<ICustomAirline>('CustomAirline', CustomAirlineSchema);

export default CustomAirline;
