import mongoose, { Schema, Document, Model } from 'mongoose';

export interface ICustomAirport extends Document {
  iata: string;
  city: string;
  name: string;
  country: string;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const CustomAirportSchema = new Schema<ICustomAirport>(
  {
    iata: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      maxlength: 10,
    },
    city: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    name: {
      type: String,
      default: '',
      trim: true,
      maxlength: 200,
    },
    country: {
      type: String,
      default: '',
      trim: true,
      maxlength: 100,
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
  },
  { timestamps: true }
);

CustomAirportSchema.index({ iata: 1, city: 1 }, { unique: true });

const CustomAirport: Model<ICustomAirport> =
  mongoose.models.CustomAirport ||
  mongoose.model<ICustomAirport>('CustomAirport', CustomAirportSchema);

export default CustomAirport;
